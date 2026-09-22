/** DeepAgent 执行器共享类型与 Docker 后端守卫 */
import { DockerSandboxBackend } from '../docker-sandbox-backend.js';

export type DockerSandboxBackendInstance = DockerSandboxBackend;

export function isDockerSandboxBackend(candidate: unknown): candidate is DockerSandboxBackendInstance {
  return candidate instanceof DockerSandboxBackend;
}

export type CommandExecutionResult = {
  output: string;
  exitCode: number | null;
  truncated?: boolean;
};

export type CommandExecutionBackend<TResult extends CommandExecutionResult = CommandExecutionResult> = {
  execute(command: string): Promise<TResult>;
};
