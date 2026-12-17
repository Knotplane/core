import {
  DockerApiError,
  decodeDockerLogStream,
  decodeDockerStdoutStream,
  dockerRequest,
} from "./docker.ts";
import { configureDockerHost } from "../bundled/runtime/src/docker.ts";

let installed = false;

/** Installs Core's one Docker implementation for the bundled runtime. */
export function installBundledRuntimeHost(): void {
  if (installed) return;
  configureDockerHost({
    DockerApiError,
    dockerRequest,
    decodeDockerLogStream,
    decodeDockerStdoutStream,
  });
  installed = true;
}
