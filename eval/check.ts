// Validates every fixture in eval/dataset without calling a model.
// Usage: npx tsx eval/check.ts
import { loadDataset, checkCase } from "./run";

const cases = loadDataset();
let bad = 0;
for (const c of cases) {
  const problems = checkCase(c);
  if (problems.length > 0) {
    bad += 1;
    console.log(`FAIL ${c.id}: ${problems.join(" | ")}`);
  } else {
    console.log(`ok   ${c.id}  ${c.clean ? "clean" : `golden=${c.golden.length}`}`);
  }
}
console.log(`${cases.length} fixtures, ${bad} with problems`);
process.exit(bad === 0 ? 0 : 1);
