import { readFileSync } from 'node:fs';

import type { FastifyInstance, RouteOptions } from 'fastify';
import { jsonSchemaTransform } from 'fastify-type-provider-zod';

import { demoSurfaceEnabled } from './iam/accounts.js';

export const OPENAPI_SURFACE = new Set(['/docs', '/docs/oauth2-redirect', '/redoc', '/openapi.json']);

interface SemanticOperationContract {
  parameters?: unknown;
  requestBody?: unknown;
  responses?: unknown;
}
interface SemanticContract {
  components?: { schemas?: Record<string, unknown> };
  operations: Record<string, SemanticOperationContract>;
}

let cachedSemanticContract: SemanticContract | null = null;
function semanticContract(): SemanticContract {
  if (cachedSemanticContract === null) {
    cachedSemanticContract = JSON.parse(
      readFileSync(new URL('./openapi_semantic_contract.json', import.meta.url), 'utf8'),
    ) as SemanticContract;
  }
  return cachedSemanticContract;
}


export interface RecordedRoute {
  method: string;
  /** OpenAPI-style path, e.g. `/api/users/{username}`. */
  path: string;
  /** Fastify-style path as registered, e.g. `/api/users/:username`. */
  rawPath: string;
  operationId: string;
  options: RouteOptions;
}

export interface OpenApiRegistry {
  routes: RecordedRoute[];
  document(): Record<string, unknown>;
}

export function normalizeFastifyPath(url: string): string {
  const noQuery = url.split('?')[0] ?? url;
  return noQuery.replace(/:([A-Za-z0-9_]+)/g, '{$1}').replace(/\/\*$/, '/{topic:path}');
}

function operationId(method: string, path: string): string {
  const words = path
    .replace(/[{}:]/g, ' ')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((part) => part.replace(/[^A-Za-z0-9]/g, ''));
  return `${method.toLowerCase()}_${words.join('_') || 'root'}`;
}

function buildDocument(routes: RecordedRoute[]): Record<string, unknown> {
  const contract = semanticContract();
  const document: Record<string, unknown> = {
    openapi: '3.1.0',
    info: { title: 'Atlas API', version: '0.1.0' },
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer' },
        sessionCookie: { type: 'apiKey', in: 'cookie', name: 'atlas_session' },
      },
      schemas: contract.components?.schemas ?? {},
    },
    paths: {} as Record<string, Record<string, unknown>>,
  };
  const paths = document.paths as Record<string, Record<string, unknown>>;
  for (const route of routes) {
    const operation: Record<string, unknown> = {
      operationId: route.operationId,
      responses: { '200': { description: 'Successful Response' } },
    };
    if (route.options.schema) {
      const transformed = jsonSchemaTransform({
        schema: route.options.schema as never,
        url: route.rawPath,
        route: route.options,
        openapiObject: document as never,
      } as never);
      const schema = transformed.schema as Record<string, unknown> | undefined;
      if (schema) {
        const { body, querystring, params, headers, response, ...rest } = schema;
        Object.assign(operation, rest);
        if (body) {
          operation.requestBody = {
            required: true,
            content: { 'application/json': { schema: body } },
          };
        }
        const parameters: Record<string, unknown>[] = [];
        for (const [name, value] of Object.entries((params as Record<string, unknown> | undefined) ?? {})) {
          if (value && typeof value === 'object' && 'properties' in value) {
            for (const [prop, propSchema] of Object.entries((value as { properties: Record<string, unknown> }).properties)) {
              parameters.push({ name: prop, in: 'path', required: true, schema: propSchema });
            }
          } else if (value) {
            parameters.push({ name, in: 'path', required: true, schema: value });
          }
        }
        for (const [prop, propSchema] of Object.entries((querystring as Record<string, unknown> | undefined) ?? {})) {
          parameters.push({ name: prop, in: 'query', required: false, schema: propSchema });
        }
        for (const [prop, propSchema] of Object.entries((headers as Record<string, unknown> | undefined) ?? {})) {
          parameters.push({ name: prop, in: 'header', required: false, schema: propSchema });
        }
        if (parameters.length > 0) operation.parameters = parameters;
        if (response && typeof response === 'object') {
          operation.responses = response;
        }
      }
    }
    const contractOp = contract.operations[`${route.method.toUpperCase()} ${route.path}`]
      ?? contract.operations[`${route.method.toUpperCase()} ${route.path.replace(/\{([^}:]+):path\}/g, '{$1}')}`];
    if (contractOp) {
      if (contractOp.parameters !== undefined) operation.parameters = contractOp.parameters;
      else delete operation.parameters;
      if (contractOp.requestBody !== undefined) operation.requestBody = contractOp.requestBody;
      else delete operation.requestBody;
      if (contractOp.responses !== undefined) operation.responses = contractOp.responses;
    }
    paths[route.path] ??= {};
    paths[route.path]![route.method.toLowerCase()] = operation;
  }
  return document;
}

const docsHtml = `<!doctype html>
<html><head><meta charset="utf-8"><title>Atlas API Docs</title>
<link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css"></head>
<body><div id="swagger-ui"></div>
<script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
<script>window.onload = () => window.SwaggerUIBundle({ url: '/openapi.json', dom_id: '#swagger-ui' });</script>
</body></html>`;

const redocHtml = `<!doctype html>
<html><head><meta charset="utf-8"><title>Atlas API ReDoc</title></head>
<body><redoc spec-url="/openapi.json"></redoc>
<script src="https://cdn.redoc.ly/redoc/latest/bundles/redoc.standalone.js"></script>
</body></html>`;

const oauthRedirectHtml = `<!doctype html><html><head><title>OAuth2 Redirect</title></head>
<body><script>window.opener && window.opener.postMessage(window.location.search, '*'); window.close();</script></body></html>`;

export function registerOpenApi(app: FastifyInstance): OpenApiRegistry {
  const routes: RecordedRoute[] = [];

  app.addHook('onRoute', (routeOptions) => {
    const rawMethods = Array.isArray(routeOptions.method) ? routeOptions.method : [routeOptions.method];
    for (const rawMethod of rawMethods) {
      const method = String(rawMethod).toUpperCase();
      if (method === 'HEAD' || method === 'OPTIONS') continue;
      const path = normalizeFastifyPath(routeOptions.url);
      routes.push({
        method,
        path,
        rawPath: routeOptions.url,
        operationId: routeOptions.schema?.operationId ?? operationId(method, path),
        options: routeOptions,
      });
    }
  });

  app.addHook('onRequest', async (request, reply) => {
    if (!OPENAPI_SURFACE.has(request.url.split('?')[0] ?? request.url)) return;
    if (!demoSurfaceEnabled()) return reply.code(404).send({ detail: 'Not Found' });
    return undefined;
  });

  app.get('/openapi.json', async () => buildDocument(routes));
  app.get('/docs', async (_request, reply) => reply.type('text/html; charset=utf-8').send(docsHtml));
  app.get('/docs/oauth2-redirect', async (_request, reply) => reply.type('text/html; charset=utf-8').send(oauthRedirectHtml));
  app.get('/redoc', async (_request, reply) => reply.type('text/html; charset=utf-8').send(redocHtml));

  return { routes, document: () => buildDocument(routes) };
}


export interface PythonRouteSnapshot {
  route_count: number;
  routes: Array<[string, string, string]>;
  openapi_path_count: number;
}

export interface RouteParity {
  pythonTotal: number;
  tsTotal: number;
  implemented: number;
  unknown: string[];
  missing: string[];
  tsRoutes: string[];
}

export function routeKey(method: string, path: string): string {
  return `${method.toUpperCase()} ${path}`;
}

export function compareRouteParity(
  tsRoutes: Array<{ method: string; path: string }>,
  snapshot: PythonRouteSnapshot,
): RouteParity {
  const expected = new Set(snapshot.routes.map(([method, path]) => routeKey(method, path)));
  const tsKeys = [...new Set(tsRoutes.map((route) => routeKey(route.method, route.path)))].sort();
  const implementedKeys: string[] = [];
  const unknown: string[] = [];
  for (const key of tsKeys) {
    if (expected.has(key)) implementedKeys.push(key);
    else unknown.push(key);
  }
  const missing = [...expected].filter((key) => !tsKeys.includes(key)).sort();
  return {
    pythonTotal: expected.size,
    tsTotal: tsKeys.length,
    implemented: implementedKeys.length,
    unknown,
    missing,
    tsRoutes: tsKeys,
  };
}
