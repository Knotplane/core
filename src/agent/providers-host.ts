import { assertStreamSucceeded } from "./delivery.ts";
import { DockerApiError, decodeDockerLogStream, decodeDockerStdoutStream, dockerRequest } from "./docker.ts";
import { configureDockerHost } from "../bundled/providers/src/docker.ts";

let installed = false;

/** Installs the Agent's single Docker implementation for bundled providers. */
export function installBundledProviderHost(): void {
  if (installed) return;
  configureDockerHost({ DockerApiError, dockerRequest, decodeDockerLogStream, decodeDockerStdoutStream, assertStreamSucceeded });
  installed = true;
}
