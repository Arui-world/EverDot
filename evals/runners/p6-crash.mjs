import { killAt } from "../../tests/app/p6-matrix.mjs";
for (const point of ["inbox", "assign", "claim", "reserve", "receipt"]) {
  for (let i = 0; i < 20; i++) await killAt(point);
  console.log(point, "20/20");
}
