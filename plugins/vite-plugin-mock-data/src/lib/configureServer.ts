import type { IncomingMessage } from 'node:http';

import fastifyFormbody from '@fastify/formbody';
import fastifyStatic from '@fastify/static';
import type {
  FastifyInstance,
  FastifyServerOptions,
  RouteHandlerMethod
} from 'fastify';
import fastify from 'fastify';
import { isObject } from 'is-what-type';
import type { Connect, ViteDevServer } from 'vite';

import type { MockData, RouteConfig } from '../types';
import { parseRouteKey } from './parseRouteKey';


/**
 * 静态数据发送 handler：
 *   - 对象 / 数组（isObject 为真，数组也是 object）→ `reply.send(data)`，fastify 序列化为 JSON；
 *   - 其他（string / number / boolean / null）→ `String()` 转成字符串按文本发送
 *     （fastify 对 string 默认 Content-Type: text/plain）。
 */
function createStaticHandler(data: MockData): RouteHandlerMethod {
  return (_request, reply) => {
    reply.send(isObject(data) ? data : String(data));
  };
}

/**
 * 在 fastify 实例上注册单条 mock 路由。
 *
 * 路由值只分两种（与 types.ts 的 RouteValue 一一对应）：
 *   - 函数 → 原样透传，它就是 fastify 的 handler
 *     （fastify 原生处理两种响应方式：async 返回值自动发送 / 内部 reply.send()）；
 *   - 其他一切（对象 / 数组 / string / number / boolean / null）→ 静态数据，
 *     由 createStaticHandler 生成 handler 发送。
 */
function registerMockRoute(
  app: FastifyInstance,
  routes: RouteConfig[],
) {
  for (const route of routes) {
    for (const [xpath, raw] of Object.entries(route)) {
      const { methods, pathname } = parseRouteKey(xpath);

      app.route({
        method: methods,
        url: pathname,
        handler: typeof raw === 'function' ? raw : createStaticHandler(raw)
      });
    }
  }
}

/**
 * Mounts mock routes on the Vite dev server via a fastify instance.
 *
 * fastify is embedded as a connect middleware by emitting `request` on its
 * internal server (`app.server.emit('request', req, res)`), so the plugin keeps
 * the exact middleware semantics of the previous find-my-way based implementation:
 *   - matched mock routes are answered by fastify;
 *   - unmatched requests fall through to the next middleware via
 *     `setNotFoundHandler` + `reply.hijack()` + `next()`.
 *
 * Route config contract (unchanged from before):
 *   key = "METHOD /path", supports `METHOD1/METHOD2 /path` and `:param`.
 */
export async function configureServer(
  server: ViteDevServer,
  fastifyOptions: FastifyServerOptions,
  routes: RouteConfig[],
  cwd: string,
  base: string | undefined
) {
  /*
   * connect 的 next 回调要跨到 fastify 的 404 handler 里才能调用，但这个 handler 拿不到 next。
   * 原来是把 next 挂在 `request.raw.__mockNext` 上：为了读写它得把 raw 断言成自定义的
   * `ViteRequest`（IncomingMessage 的子类型），而那个对象不是用构造函数造出来的，
   * 断言就是在撒谎。换成 WeakMap 后键仍是真正的 IncomingMessage，不需要任何断言。
   *
   * The connect `next` has to survive into fastify's 404 handler, which can't see it.
   * Hanging it on `request.raw.__mockNext` forced a `ViteRequest` assertion on an object
   * that was never constructed as one; a WeakMap keeps the honest IncomingMessage key.
   */
  const pendingNext = new WeakMap<IncomingMessage, Connect.NextFunction>();

  const app = fastify({ logger: false, ...fastifyOptions });

  void app.register(fastifyFormbody);

  // Register @fastify/static so user handlers can call `reply.sendFile()`
  // to serve files from disk (the `file` route config field was removed —
  // this capability now lives entirely in user function handlers).
  //
  // `serve: false` is mandatory here: by default @fastify/static registers
  // a `GET/HEAD *` wildcard route that serves every REAL file under `root`
  // (= project root) straight from disk — index.html without Vite's injected
  // client script, raw untransformed /src/main.tsx, etc. In a real app (React,
  // Vue...) that bypasses Vite's transform pipeline entirely and the page
  // blows up. `wildcard: false` is not an option either — it globs the whole
  // project at startup and registers one route per file. With `serve: false`
  // the reply.sendFile()/download() decorators are still installed (they are
  // independent of route registration) and NO route is hijacked.
  void app.register(fastifyStatic, {
    root: cwd,
    serve: false,
    setHeaders(reply, pathname) {
      reply.header('Access-Control-Allow-Origin', '*');
      if (/\.[tj]sx?$/.test(pathname)) {
        reply.header('Content-Type', 'application/javascript');
      }
      const headers = server.config.server.headers;
      if (headers) {
        for (const [key, val] of Object.entries(headers)) {
          if (val) {
            reply.header(key, val);
          }
        }
      }
    }
  });

  // Let unmatched requests fall through to Vite's middleware chain.
  app.setNotFoundHandler((request, reply) => {
    reply.hijack();
    const next = pendingNext.get(request.raw);
    pendingNext.delete(request.raw);
    next?.();
  });

  if (base) {
    app.register((instance, opts, done) => {
      registerMockRoute(instance, routes);
      done();
    }, { prefix: base });
  }
  else {
    registerMockRoute(app, routes);
  }

  await app.ready();

  server.middlewares.use((req, res, next) => {
    pendingNext.set(req, next);
    // app.routing(req, res);
    app.server.emit('request', req, res);
  });
}
