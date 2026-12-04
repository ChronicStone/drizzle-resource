import { AsyncLocalStorage } from "node:async_hooks";

import { BadRequestException, Inject } from "@nestjs/common";
import type {
  CallHandler,
  DynamicModule,
  ExecutionContext,
  InjectionToken,
  ModuleMetadata,
  NestInterceptor,
  OptionalFactoryDependency,
  PipeTransform,
  Provider,
} from "@nestjs/common";
import { APP_INTERCEPTOR } from "@nestjs/core";
import type { QueryEvent, QueryObserver } from "@drizzle-resource/core";
import { Observable } from "rxjs";

/** What the module needs from an engine: `createQueryEngine(...)` and every `withContext()`. */
export interface ConnectableEngine<TDb = any> {
  connect(db: TDb, options?: { onQuery?: QueryObserver }): void;
}

type EngineDb<TEngine extends ConnectableEngine> = Parameters<TEngine["connect"]>[0];

/** What `forRoot` attaches to the engine at boot. */
export interface DrizzleResourceConnection<TDb> {
  /** The database every query runs on. */
  db: TDb;
  /** Called for every statement, next to the engine's own `onQuery`. */
  onQuery?: QueryObserver;
}

interface RootOptions<TEngine extends ConnectableEngine> {
  /** The engine, defined at module scope with `db: drizzle.mock({ relations })`. */
  engine: TEngine;
  /**
   * Add a `Server-Timing` header to every HTTP response: the time the engine spent per stage
   * (count, ids, rows, facets, summary). Off by default: browsers show it to anyone.
   */
  serverTiming?: boolean;
}

/** The connected engine. `forFeature` providers depend on it, so they exist only once connected. */
const CONNECTED_ENGINE = Symbol("drizzle-resource:engine");
const CONNECTION = Symbol("drizzle-resource:connection");

const resourceTokens = new WeakMap<object, symbol>();

/** The injection token of a resource; `@InjectResource(resource)` uses it. */
export function getResourceToken(resource: object): symbol {
  let token = resourceTokens.get(resource);
  if (!token) {
    const key = (resource as { key?: unknown }).key;
    token = Symbol(`drizzle-resource:${typeof key === "string" ? key : "resource"}`);
    resourceTokens.set(resource, token);
  }
  return token;
}

/** Inject a resource listed in `DrizzleResourceModule.forFeature([...])`, typed as `typeof resource`. */
export function InjectResource(resource: object): PropertyDecorator & ParameterDecorator {
  return Inject(getResourceToken(resource));
}

export class DrizzleResourceModule {
  /** Connect the engine to a database you already have. */
  static forRoot<TEngine extends ConnectableEngine>(
    options: RootOptions<TEngine> & DrizzleResourceConnection<EngineDb<TEngine>>,
  ): DynamicModule {
    const { engine, serverTiming, ...connection } = options;
    return DrizzleResourceModule.forRootAsync({
      engine,
      serverTiming,
      useFactory: () => connection,
    });
  }

  /** Connect the engine to a database another provider builds, such as a Drizzle service. */
  static forRootAsync<TEngine extends ConnectableEngine>(
    options: RootOptions<TEngine> & {
      imports?: ModuleMetadata["imports"];
      inject?: Array<InjectionToken | OptionalFactoryDependency>;
      useFactory: (
        ...args: any[]
      ) =>
        | DrizzleResourceConnection<EngineDb<TEngine>>
        | Promise<DrizzleResourceConnection<EngineDb<TEngine>>>;
    },
  ): DynamicModule {
    const { engine, serverTiming = false } = options;
    const providers: Provider[] = [
      { provide: CONNECTION, useFactory: options.useFactory, inject: options.inject ?? [] },
      {
        provide: CONNECTED_ENGINE,
        inject: [CONNECTION],
        useFactory: (connection: DrizzleResourceConnection<EngineDb<TEngine>>) => {
          const observers = [connection.onQuery, serverTiming ? recordServerTiming : undefined];
          const active = observers.filter((observer) => observer !== undefined);
          engine.connect(connection.db, {
            onQuery: active.length
              ? (event) => {
                  for (const observer of active) observer(event);
                }
              : undefined,
          });
          return engine;
        },
      },
    ];
    if (serverTiming) {
      providers.push({ provide: APP_INTERCEPTOR, useValue: new ServerTimingInterceptor() });
    }
    return {
      module: DrizzleResourceModule,
      global: true,
      imports: options.imports ?? [],
      providers,
      exports: [CONNECTED_ENGINE],
    };
  }

  /** Make resources injectable in this module with `@InjectResource(resource)`. */
  static forFeature(resources: readonly object[]): DynamicModule {
    const providers: Provider[] = resources.map((resource) => ({
      provide: getResourceToken(resource),
      // Depends on the connected engine, so a resource is never handed out before `connect`.
      inject: [CONNECTED_ENGINE],
      useFactory: () => resource,
    }));
    return {
      module: DrizzleResourceModule,
      providers,
      exports: providers.map((provider) => (provider as { provide: symbol }).provide),
    };
  }
}

/** A Standard Schema (zod 4, valibot 1), as `requestSchema(resource)` returns. */
interface StandardSchema<TOutput> {
  "~standard": {
    validate(value: unknown): StandardResult<TOutput> | Promise<StandardResult<TOutput>>;
  };
}
type StandardResult<TOutput> =
  | { value: TOutput; issues?: undefined }
  | {
      issues: ReadonlyArray<{
        message: string;
        path?: ReadonlyArray<PropertyKey | { key: PropertyKey }>;
      }>;
    };
/** A compiled Vine validator: `vine.compile(requestSchema(resource))`. */
interface VineValidator<TOutput> {
  validate(value: unknown): Promise<TOutput>;
}

export type RequestValidator<TOutput> =
  | StandardSchema<TOutput>
  | VineValidator<TOutput>
  | ((value: unknown) => TOutput | Promise<TOutput>);

/** One problem with a request body, at a dotted path such as `pagination.pageSize`. */
export interface RequestIssue {
  path: string;
  message: string;
}

/**
 * Validate a list request body with the schema `requestSchema(resource)` gives (zod, valibot, or a
 * compiled vine validator). A bad body answers 400 with every issue and its path, never a 500.
 *
 * `@Body(new ResourceQueryPipe(accountQuery)) request: QueryRequestInput`
 */
export class ResourceQueryPipe<TOutput = unknown> implements PipeTransform<
  unknown,
  Promise<TOutput>
> {
  constructor(private readonly validator: RequestValidator<TOutput>) {}

  async transform(value: unknown): Promise<TOutput> {
    const validator = this.validator;
    if (typeof validator === "object" && validator !== null && "~standard" in validator) {
      const result = await validator["~standard"].validate(value);
      if (result.issues) throw invalid(result.issues.map(standardIssue));
      return result.value;
    }
    try {
      return typeof validator === "function"
        ? await validator(value)
        : await (validator as VineValidator<TOutput>).validate(value);
    } catch (error) {
      // A function validator that throws, such as `(body) => schema.parse(body)`.
      const issues = (error as { issues?: unknown }).issues;
      if (
        Array.isArray(issues) &&
        issues.length > 0 &&
        issues.every((issue) => typeof issue?.message === "string")
      ) {
        throw invalid(issues.map(standardIssue));
      }
      const messages = (error as { messages?: unknown }).messages;
      if (Array.isArray(messages)) {
        throw invalid(
          messages.map((issue: { field?: string; message?: string }) => ({
            path: issue.field ?? "",
            message: issue.message ?? "invalid",
          })),
        );
      }
      throw error;
    }
  }
}

function standardIssue(issue: {
  message: string;
  path?: ReadonlyArray<PropertyKey | { key: PropertyKey }>;
}): RequestIssue {
  const path = (issue.path ?? [])
    .map((part) => String(typeof part === "object" ? part.key : part))
    .join(".");
  return { path, message: issue.message };
}

function invalid(issues: RequestIssue[]) {
  return new BadRequestException({ message: "Invalid list request", issues });
}

const timings = new AsyncLocalStorage<Map<string, number>>();

/** Adds each statement's time to the HTTP request it belongs to. */
function recordServerTiming(event: QueryEvent) {
  const store = timings.getStore();
  if (!store) return;
  store.set(event.stage, (store.get(event.stage) ?? 0) + event.ms);
}

/**
 * Writes `Server-Timing: count;dur=12.3, ids;dur=1.4, rows;dur=2.0` on HTTP responses. Registered
 * by `forRoot({ serverTiming: true })`; works with Express and Fastify.
 */
export class ServerTimingInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== "http") return next.handle();
    const response = context.switchToHttp().getResponse();
    const store = new Map<string, number>();
    const write = () => {
      if (store.size === 0) return;
      const value = [...store]
        .map(([stage, ms]) => `${stage};dur=${Math.round(ms * 10) / 10}`)
        .join(", ");
      const existing =
        typeof response.getHeader === "function" ? response.getHeader("Server-Timing") : undefined;
      const header = existing ? `${existing}, ${value}` : value;
      // Express (`res.header` is an alias of `res.set`) and Fastify (`reply.header`) both have it;
      // a Fastify reply has no `setHeader`.
      if (typeof response.header === "function") response.header("Server-Timing", header);
      else if (typeof response.setHeader === "function")
        response.setHeader("Server-Timing", header);
    };
    return new Observable((subscriber) =>
      timings.run(store, () =>
        next.handle().subscribe({
          next: (value) => {
            write();
            subscriber.next(value);
          },
          error: (error) => {
            write();
            subscriber.error(error);
          },
          complete: () => subscriber.complete(),
        }),
      ),
    );
  }
}
