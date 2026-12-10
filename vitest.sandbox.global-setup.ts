import { isolateHome } from "./vitest.global-setup.js";

/** The sandbox suite runs `docker` after `pnpm test:sandbox` built its image with the caller's Docker context. */
export default function setup(): () => void {
  return isolateHome({ keepDockerConfig: true });
}
