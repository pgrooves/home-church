/* ===========================================================================
   What the new guide notification says. Pins the church's wording from
   November 29, 2026, "The sermon guide for Briana's sermon this morning is
   live in the app", and how it reads on a Monday send.

   Reads the wording fenced between @@ guide-note:start and @@ guide-note:end
   in send-push, the same way tests/approval-notify.test.js reads its block.
   =========================================================================== */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { stripTypeScriptTypes } = require('node:module');

process.removeAllListeners('warning');

if (typeof stripTypeScriptTypes !== 'function') {
  console.log('SKIP  guide note: node ' + process.version +
    ' has no module.stripTypeScriptTypes. Needs node 22.13 or newer.');
  process.exit(0);
}

let pass = 0, fail = 0;
const ok = (label, got, want) => {
  if (got === want) { console.log('PASS  ' + label); pass++; }
  else { console.log('FAIL  ' + label + '\n        got  ' + got + '\n        want ' + want); fail++; }
};

const source = fs.readFileSync(
  path.join(__dirname, '..', 'supabase', 'functions', 'send-push', 'index.ts'), 'utf8');
const start = source.indexOf('/* @@ guide-note:start */');
const end = source.indexOf('/* @@ guide-note:end */');
if (start < 0 || end < 0) { console.log('FAIL  guide-note markers missing from send-push'); process.exit(1); }

const ctx = {};
vm.runInNewContext(stripTypeScriptTypes(source.slice(start, end)) +
  '\nthis.guideBody = guideBody; this.guideGreeting = guideGreeting;', ctx);

const sun = new Date('2026-11-29T19:30:00Z');   // 1:30pm Sunday, Chicago
const mon = new Date('2026-11-30T14:00:00Z');   // 8am Monday, Chicago
ok('Sunday send, the church\'s own words',
  ctx.guideBody('Briana', '2026-11-29', sun),
  'The sermon guide for Briana’s sermon this morning is live in the app');
ok('Monday 8am send says yesterday',
  ctx.guideBody('Stephen', '2026-11-29', mon),
  'The sermon guide for Stephen’s sermon yesterday is live in the app');
ok('later than Monday says on Sunday',
  ctx.guideBody('Stephen', '2026-11-22', mon),
  'The sermon guide for Stephen’s sermon on Sunday is live in the app');
ok('Sunday late at night is still Sunday in Chicago',
  ctx.guideBody('Briana', '2026-11-29', new Date('2026-11-30T05:30:00Z')),
  'The sermon guide for Briana’s sermon this morning is live in the app');
ok('no preacher',
  ctx.guideBody(null, '2026-11-29', sun),
  'The sermon guide for this morning’s sermon is live in the app');
ok('no preacher, no date',
  ctx.guideBody('', null, sun),
  'This week’s sermon guide is live in the app');
ok('no date, name only',
  ctx.guideBody('Briana', null, sun),
  'The sermon guide for Briana’s sermon is live in the app');
ok('never the working title or the series',
  /Working Title|Advent|Part/.test(ctx.guideBody('Briana', '2026-11-29', sun)), false);
ok('Monday morning greeting',
  ctx.guideGreeting(mon), 'Good morning!');
ok('Sunday greeting',
  ctx.guideGreeting(new Date('2026-11-15T20:00:00Z')), 'Happy Sunday!');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
