import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const source = readFileSync("worker.js", "utf8");
const routeStart = source.indexOf('if (url.pathname === "/api/predictions")');
assert.notEqual(routeStart, -1, "Sportmonks prediction route must exist");

const sampleSize = source.indexOf(
  "const sampleSize = { home: homeForm.length, away: awayForm.length };",
  routeStart
);
assert.notEqual(sampleSize, -1, "Sportmonks prediction sample-size block must exist");

const teamIntelligence = source.indexOf(
  "function buildTeamIntelligence(form, venue)",
  sampleSize
);
assert.notEqual(teamIntelligence, -1, "Sportmonks team-intelligence block must exist");

for (const variable of ["firstHalfHomeCount", "firstHalfAwayCount"]) {
  const declaration = source.indexOf("const " + variable + " =", sampleSize);
  assert.ok(
    declaration > sampleSize && declaration < teamIntelligence,
    variable + " must be declared in the Sportmonks prediction scope before diagnostics use it"
  );
}

console.log("Sportmonks prediction-scope regression check passed.");
