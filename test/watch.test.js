'use strict';
// What M Track keeps and takes from the car's signals while it listens to them (mt_probe.js Live, mt_sign.js Sign), each
// time on a clock of the test's own. Node 8 compatible.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const A = path.join(__dirname, '..', 'apps', 'markwwd_mtrack') + path.sep;
const P = require(A + 'mt_probe'), M = require(A + 'mt_members'), S = require(A + 'mt_sign'), Steps = require(A + 'mt_steps');

const DDS = 'de.x.DisplayDataServer', PEDAL = 'de.x.Pedal', TSD = 'de.x.TrafficSignDisplayControl';
const field = (iface, name) => ({ iface, instance: '1', others: [], fields: { [name]: 'rs' }, events: [] });
/** A recorder on the test's clock: feed(iface, name, value), at `r.t` ms, at `r.kmh`. */
async function recorder(targets, o) {
    const r = { t: 1e6, kmh: 50, subs: {} };
    const signals = { watch(iface, i, h) { r.subs[iface] = { available: true, h, shutdown() { this.over = true; } }; return Promise.resolve(r.subs[iface]); } };
    r.live = new P.Live(Object.assign({ signals, targets, log: null, now: () => r.t, clock: () => 't' + r.t, speed: () => r.kmh }, o));
    await r.live.start();
    clearInterval(r.live.lookTimer);                        // (the test looks itself)
    r.feed = (iface, name, v) => r.subs[iface].h[name](v);
    return r;
}
/** The cluster's display data in short: more than a small signal, so it is looked at member by member. */
const wide = (more) => Object.assign({ activeCruiseControl: { symbolACC: 'LDM_CAR_OFF', barsColorACC: 'LDM_OFF', accBarsHUD: 0 }, ldmSym: 'LDM_SYM_NONE', ldmSymColor: 'LDM_OFF', cruiseCtrlSpeedHUD: 65535, rpm: 0, pad: 'x'.repeat(60), more: new Array(60).fill(0).map((x, i) => ({ part: i % 3 })) }, more);

module.exports = {
    async 'a change that came too soon after the last look is kept with its own time and speed, not those of the next look'() {
        const r = await recorder([field(TSD, 'displaySpeedLimitX')], { lookMs: 250 });
        r.feed(TSD, 'displaySpeedLimitX', { v: 1 });
        r.t += 100; r.kmh = 60;
        r.feed(TSD, 'displaySpeedLimitX', { v: 2 });
        // nothing for a long time, then the next one: both are there, the first as it was
        r.t += 60000; r.kmh = 120;
        r.feed(TSD, 'displaySpeedLimitX', { v: 3 });
        assert.deepStrictEqual(r.live.rows[0].hist, [{ at: 't1000000', sp: 50, text: '{"v":1}' }, { at: 't1000100', sp: 60, text: '{"v":2}' }, { at: 't1060100', sp: 120, text: '{"v":3}' }]);
        r.live.stop();
    },
    async 'the measurements in a big signal are known from drive to drive: what changed seldom before is not pushed out'() {
        const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mt-often-')), 'h.json');
        const drive = async (from, more) => {
            const r = await recorder([field(DDS, 'functionalLibraryData')], { file, lookMs: 0 });
            for (let i = 0; i < 60; i++) { r.t += 100; r.feed(DDS, 'functionalLibraryData', wide(Object.assign({ rpm: from + i, coolant: from + i, cruiseCtrlSpeedHUD: i % 2 ? 80 : 65535 }, more && more(i)))); }
            const h = r.live.rows[0].hist.map((x) => x.text);
            r.live.stop();
            return h;
        };
        const first = await drive(1000, (i) => ({ ldmSymColor: i < 30 ? 'LDM_OFF' : 'LDM_ACTIVE' }));
        assert.ok(first.some((x) => x === 'ldmSymColor: LDM_OFF -> LDM_ACTIVE'));
        for (let n = 0; n < 6; n++) {
            const h = await drive(5000 + n * 1000);
            assert.ok(h.some((x) => x === 'ldmSymColor: LDM_OFF -> LDM_ACTIVE'), 'drive ' + (n + 2) + ': ' + h.join(' | '));
            assert.ok(!h.some((x) => /^(rpm|coolant):/.test(x)), 'no measurement in it');
        }
        const kept = JSON.parse(fs.readFileSync(file, 'utf8')).often[DDS + '.functionalLibraryData'];
        assert.deepStrictEqual(kept.sort(), ['coolant', 'rpm'], 'never a name about the cruise control: next time it may say something');
    },
    async 'a signal that sends too much is closed only after two looks, and never one the theme is drawn from'() {
        const r = await recorder([field(DDS, 'functionalLibraryData'), field(PEDAL, 'statusPedal')], { lookMs: 0 });
        const burst = (iface, name, n) => { for (let i = 0; i < n; i++) r.feed(iface, name, iface === DDS ? wide({ rpm: i }) : { i }); };
        const look = () => { r.t += 2000; r.live._look(); };
        burst(DDS, 'functionalLibraryData', 1000); burst(PEDAL, 'statusPedal', 100);
        r.live.limiter(r.t); r.live.cruise(r.t);
        look();
        assert.ok(!r.subs[PEDAL].over, 'once: it may have been the head unit catching up');
        burst(PEDAL, 'statusPedal', 1); burst(DDS, 'functionalLibraryData', 1000);
        look();
        burst(PEDAL, 'statusPedal', 100); burst(DDS, 'functionalLibraryData', 1000);
        look();
        assert.ok(!r.subs[PEDAL].over, 'not twice running');
        burst(PEDAL, 'statusPedal', 100); burst(DDS, 'functionalLibraryData', 1000);
        look();
        assert.ok(r.subs[PEDAL].over, 'twice running');
        assert.ok(!r.subs[DDS].over, 'the cluster\'s display data: LIM ASSIST and the cruise control come from it');
        // held up: two looks right after each other tell nothing about how much comes
        const q = await recorder([field(PEDAL, 'statusPedal')], { lookMs: 0 });
        for (let k = 0; k < 4; k++) { for (let i = 0; i < 20; i++) q.feed(PEDAL, 'statusPedal', { i }); q.t += k ? 40 : 5000; q.live._look(); }
        assert.ok(!q.subs[PEDAL].over);
        r.live.stop(); q.live.stop();
    },
    'the recognized sign: steady through short gaps; one sent only now and then leaves the place to BMW\'s'() {
        const v = (warn) => ({ presentClassLimitSpeed: 16, presentWithdrawalLimitSpeed: 1, countryCodingTrafficSign: 0, unitOfMeasurementSpeedLimit: 0, displaySupplementalSign: 0, recognitionNoPassing: 0, controlSLIWarning: warn });
        const s = new S.Sign({}), up = { recognition: true };
        let t = 1000;
        const feed = (ms) => { t += ms; s.feed('recognition', v(0), t); };
        feed(0);
        assert.strictEqual(s.src.recognition.v.raw, 80);
        const early = s.read(t, up);
        assert.ok(!early.limit && early.none === true, 'just begun: BMW\'s sign is not shown first, at another place');
        for (let i = 0; i < 6; i++) feed(500);
        assert.strictEqual(s.read(t, up).limit, 80);
        feed(2500);
        assert.strictEqual(s.read(t, up).limit, 80, 'one message late');
        assert.strictEqual(s.read(t + 2900, up).limit, 80);
        assert.ok(!s.read(t + 3500, up).limit && !s.read(t + 3500, up).none, 'it stopped: BMW\'s');
        feed(9000);
        assert.strictEqual(s.read(t, up).limit, 80, 'back again: known to keep coming');
        // one that comes and stops at once, each time: BMW's sign, and no gap in it each time a message comes
        const w = new S.Sign({});
        t = 1000;
        for (let i = 0; i < 4; i++) {
            t += 20000;
            w.feed('recognition', v(0), t);
            const r = w.read(t, up);
            assert.ok(!r.limit);
            if (i) assert.ok(!r.none, 'message ' + (i + 1) + ': BMW\'s sign stays');
        }
    },
    'BMW\'s speed warning, by its name or its number, in either signal'() {
        const at = (kind, warn) => {
            const s = new S.Sign({ scale: 'class' });
            if (kind === 'display') s.feed(kind, { displaySpeedLimit: 16, invalidFlag: 0, displaySymbolStyle: 0, displaySpeedLimitUnit: 0, displaySpeedLimitSupplemental: 0, displayNoPassingRestriction: 0, displaySpeedLimitWarning: warn }, 1000);
            else for (let i = 0; i < 8; i++) s.feed(kind, { presentClassLimitSpeed: 16, presentWithdrawalLimitSpeed: 1, countryCodingTrafficSign: 0, unitOfMeasurementSpeedLimit: 0, displaySupplementalSign: 0, recognitionNoPassing: 0, controlSLIWarning: warn }, 1000 + i * 500);
            const r = s.read(kind === 'display' ? 1000 : 4500, { [kind]: true });
            assert.strictEqual(r.limit, 80, kind + ': ' + r.why);
            return r.warn;
        };
        ['display', 'recognition'].forEach((k) => assert.deepStrictEqual(['SLI_WARNUNG_NICHT_ANGEFORDERT', 0, 'SLI_WARNUNG_ANGEFORDERT', 1, 'SLI_WARNUNG_STUFE_2', 2, 7, undefined].map((w) => at(k, w)), [0, 0, 1, 1, 2, 2, 0, 0], k));
    },
    'the types about the limiter are found from the names up: the same members as a walk through all of them, in a fraction of the time'() {
        const types = {}, N = 1500;
        for (let i = 0; i < N; i++) types['T' + i] = { type: 'struct', members: [0, 1, 2].map((k) => ({ name: 'part' + k, dataRef: 'T' + (i * 3 + k + 1) })) };
        types.T700.members.push({ name: 'limiterState', dataRef: 'UInt8' });
        types.Alias = { type: 'typedef', dataRef: 'T700' };
        types.Loop = { type: 'struct', members: [{ name: 'again', dataRef: 'Loop' }, { name: 'list', dataRef: 'List' }] };
        types.List = { type: 'array', elementDataRef: 'Alias' };
        const held = M.holding(types);
        ['T0', 'T700', 'T77', 'T1', 'T1400', 'Alias', 'Loop', 'List', 'NotThere'].forEach((t) => assert.deepStrictEqual(M.membersAbout(t, types, 0, held), M.membersAbout(t, types), t));
        assert.ok(held.Loop && held.T700 && held.T0 && !held.T1400);
        assert.deepStrictEqual(M.membersAbout('Loop', types, 0, held).map((m) => m.path), ['list.limiterState']);
        assert.ok(M.membersAbout('T1', types, 0, Object.create(null)).length === 0, 'the others are not looked into');
    },
    async 'what the pages show of the head unit\'s list comes from one reading, and the list itself is not kept'() {
        const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mt-survey-')), 'list.json');
        fs.writeFileSync(file, JSON.stringify({ interfaces: { 'de.x.SpeedLimiter': { fields: { statusSpeedLimiter: { dataRef: 'State', getter: { id: 1 } } } } },
            datatypes: { State: { type: 'enum', items: { OFF: 0, ON: 1 } } }, instanceIDs: {} }));
        const res = await P.survey(150, null, file), all = P.find(file), live = new P.Live({ signals: {}, targets: [], log: null });
        assert.deepStrictEqual([res.names, res.types, res.count, res.interfaces], [P.grouped(all, 150), P.types(all, 150, null), 1, 1]);
        assert.deepStrictEqual(live.limiterNames(res, 150), live.limiterNames(all, 150));
        assert.ok(live.limiterNames(res, 150).some((l) => /statusSpeedLimiter \(r\) {2}Enum\{OFF=0, ON=1\}/.test(l)));
        assert.ok(!res.datatypes && !res.hits && res.about.every((a) => !a.members));
        const no = await P.survey(150, null, file + '.none');
        assert.ok(!no.ok && /cannot be read/.test(no.error) && /^! /.test(live.limiterNames(no, 150)[0]));
        assert.ok(/^> Reading/.test(live.limiterNames(null, 150)[0]), 'while it is being read');
        fs.writeFileSync(file, '{"interfaces": {"de.x.SpeedLimiter": {');
        const half = await P.survey(150, null, file);
        assert.ok(!half.ok && /cannot be read/.test(half.error), 'a list that ends early');
        fs.writeFileSync(file, '[1]');
        assert.ok(/another shape/.test((await P.survey(150, null, file)).error));
    },
    'the list is parsed entry by entry to the same as in one go, and what is no JSON is refused'() {
        const all = (text) => Steps.atOnce(Steps.parse(text));
        const odd = { interfaces: { 'a"b\\': { fields: { 'x}': { d: ['[', ']', '\\"', '{"a":1}'], n: -1.5e3, t: true, f: false, z: null } } }, 'e\u00e9\n': {}, empty: { l: [], o: {}, s: '' } }, datatypes: {}, list: [{ a: [1, [2]] }], text: 'a, "b": {', n: 7, nothing: null };
        [JSON.stringify(odd), JSON.stringify(odd, null, 2), ' \r\n\t' + JSON.stringify(odd, null, '\t') + '\n ', '{}', ' { } ', '{"a":{}}', '[1, {"a": 2}]', '"x"', '12', JSON.stringify({ a: 1, b: { c: 1 } })].forEach((text) => assert.deepStrictEqual(all(text), JSON.parse(text), text));
        // cut off anywhere, or with something wrong in it: refused, as JSON.parse does
        const small = '{"a":{"b":[1,{"c":"d\\"e"}],"f":2},"g":"h"}';
        for (let i = 0; i < small.length; i++) assert.throws(() => all(small.slice(0, i)), SyntaxError, small.slice(0, i));
        ['{"a":1}}', '{"a":1} x', '{"a" 1}', '{"a":1,}', '{,"a":1}', '{"a":}', '{"a":{"b":1 "c":2}}', '{a:1}', '{"a":1;"b":2}', '{"a":[1}', '{"a":{"b":tru}}'].forEach((text) => {
            assert.throws(() => JSON.parse(text), SyntaxError); assert.throws(() => all(text), SyntaxError, text);
        });
    },
    async 'a big list does not hold the app up: what else it has to do goes on while it is read'() {
        const types = {}, ifaces = {}, file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mt-big-')), 'list.json');
        for (let i = 0; i < 6000; i++) types['T' + i] = { type: 'struct', members: [0, 1, 2, 3, 4, 5].map((k) => ({ name: 'part' + k + 'Of' + i, dataRef: i > 50 && k < 2 ? 'T' + ((i * 7 + k) % (i - 1)) : 'UInt16' })) };
        for (let i = 0; i < 500; i++) { const f = {}; for (let k = 0; k < 10; k++) f['status' + k + 'X' + i] = { dataRef: 'T' + ((i * 13 + k) % 6000), getter: { id: 1 } }; ifaces['de.x.I' + i] = { fields: f }; }
        ifaces['de.x.SpeedLimiter'] = { fields: { statusSpeedLimiter: { dataRef: 'UInt8', getter: { id: 1 } } } };
        fs.writeFileSync(file, JSON.stringify({ interfaces: ifaces, datatypes: types, instanceIDs: {} }));
        // (counted: how often it lets the app's own work in between)
        const real = global.setTimeout;
        let turns = 0, res;
        global.setTimeout = function (fn, ms) { turns++; return real.apply(this, arguments); };
        try { res = await P.survey(150, null, file); } finally { global.setTimeout = real; }
        assert.deepStrictEqual([res.ok, res.interfaces, res.names[0]], [true, 501, '> de.x.SpeedLimiter']);
        assert.deepStrictEqual(res.names, P.grouped(P.find(file), 150), 'the same as in one go');
        assert.ok(turns >= 2, turns + ' turns');
        // in slices of the time it is given, and what goes wrong in it comes out
        let n = 0; turns = 0;
        const t = setInterval(() => { turns++; }, 1);
        assert.strictEqual(await Steps.slowly((function* () { for (let i = 0; i < 20; i++) { n++; yield; } return 'end'; }()), 0, 3), 'end');
        clearInterval(t);
        assert.ok(n === 20 && turns >= 5, 'one piece at a time: ' + turns);
        await Steps.slowly((function* () { yield; throw new Error('wrong'); }())).then(() => assert.fail('not refused'), (e) => assert.strictEqual(e.message, 'wrong'));
    },
};
