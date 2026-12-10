import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import setup, { isolateHome } from "./vitest.global-setup.js";

// The run's own global setup has already moved HOME. Restore what the other test files in this worker expect.
const saved = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  DOCKER_CONFIG: process.env.DOCKER_CONFIG,
};
const dirs: string[] = [];

afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function callerHome(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "yoplai-caller-home-"));
  dirs.push(dir);
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  return dir;
}

it("gives a normal run an empty home and leaves Docker to its default configuration", () => {
  const dir = callerHome();
  delete process.env.DOCKER_CONFIG;
  const cleanup = setup();
  dirs.push(process.env.HOME!);
  expect(process.env.HOME).not.toBe(dir);
  expect(process.env.HOME).toBe(process.env.USERPROFILE);
  expect(readdirSync(process.env.HOME!)).toEqual([]);
  expect(process.env.DOCKER_CONFIG).toBeUndefined();
  cleanup();
});

it("points a sandbox run at the caller's Docker configuration when DOCKER_CONFIG is unset", () => {
  const dir = callerHome();
  delete process.env.DOCKER_CONFIG;
  const cleanup = isolateHome({ keepDockerConfig: true });
  dirs.push(process.env.HOME!);
  expect(process.env.DOCKER_CONFIG).toBe(path.join(dir, ".docker"));
  expect(process.env.HOME).not.toBe(dir);
  cleanup();
});

it("keeps an explicit DOCKER_CONFIG for a sandbox run", () => {
  process.env.DOCKER_CONFIG = path.join(tmpdir(), "elsewhere", "docker");
  const cleanup = isolateHome({ keepDockerConfig: true });
  dirs.push(process.env.HOME!);
  expect(process.env.DOCKER_CONFIG).toBe(path.join(tmpdir(), "elsewhere", "docker"));
  cleanup();
});
