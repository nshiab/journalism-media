import { afterAll } from "vite-plus/test";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const originalDirectory = process.cwd();
const directory = mkdtempSync(join(tmpdir(), "journalism-media-tests-"));
symlinkSync(join(originalDirectory, "test"), join(directory, "test"));
process.chdir(directory);
afterAll(() => {
  process.chdir(originalDirectory);
  rmSync(directory, { recursive: true, force: true });
});
