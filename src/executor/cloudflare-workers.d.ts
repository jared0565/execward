/**
 * The pieces of the Workers runtime this repo imports. Hand-written and
 * minimal, because the Workers runtime types clash with the Node types the
 * rest of the repo is checked against. Replace with generated types
 * (`wrangler types`) when the TypeScript configuration is split.
 */
declare module "cloudflare:workers" {
  /** An object whose methods can be called from another isolate. */
  export class RpcTarget {}

  /** One command started in a container. A non-zero exit resolves; it does not reject. */
  export interface ContainerExecProcess {
    readonly stdout?: ReadableStream<Uint8Array> | null;
    readonly stderr?: ReadableStream<Uint8Array> | null;
    readonly exitCode: Promise<number>;
    kill(signal?: number): void;
  }

  /**
   * The container a Durable Object controls, as far as the check runner uses it
   * (the Durable Object Container API, read 2026-11-29).
   */
  export interface DurableObjectContainer {
    readonly running: boolean;
    start(options: {
      readonly image: string;
      readonly enableInternet: boolean;
      readonly instance?: string;
      readonly entrypoint?: readonly string[];
      readonly env?: Readonly<Record<string, string>>;
    }): void;
    exec(
      cmd: readonly string[],
      options?: {
        readonly cwd?: string;
        readonly env?: Readonly<Record<string, string>>;
        readonly stdin?: ReadableStream<Uint8Array> | "pipe";
        readonly stdout?: "pipe" | "ignore";
        readonly stderr?: "pipe" | "ignore" | "combined";
        readonly signal?: AbortSignal;
      },
    ): Promise<ContainerExecProcess>;
    destroy(error?: unknown): Promise<void>;
    setInactivityTimeout(durationMs: number): Promise<void>;
  }

  /** The base class of a Durable Object whose methods are called over RPC. */
  export class DurableObject<Env = unknown> {
    constructor(ctx: unknown, env: Env);
    protected readonly ctx: { readonly container?: DurableObjectContainer };
    protected readonly env: Env;
  }
}
