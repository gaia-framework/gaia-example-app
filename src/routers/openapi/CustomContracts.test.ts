import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats, { type FormatsPlugin } from 'ajv-formats';
import { load } from 'js-yaml';
import ts from 'typescript';
import { createGaiaOpenApiDocument } from '@gaia-framework/backend-core/openapi';
import { createExampleAppOpenApiDocument } from '../../openapi/createExampleAppOpenApiDocument.js';
import { customRouterExtensions } from './extensions.js';

const httpMethods = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'trace'] as const;

const root = new URL('../../../', import.meta.url);
const document = createExampleAppOpenApiDocument({ info: { version: 'test' } });
const ajv = new Ajv2020({ strict: false, allErrors: true });
(addFormats as unknown as FormatsPlugin)(ajv);
ajv.addSchema(document, 'example-contracts');

test('every custom router registration has matching operation methods and paths', () => {
  for (const [index, router] of ['customRouter', 'customRouter2'].entries()) {
    const source = ts.createSourceFile(
      `${router}.ts`, readFileSync(new URL(`src/routers/${router}.ts`, root), 'utf8'),
      ts.ScriptTarget.Latest, true,
    );
    const expected: string[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
          node.expression.expression.getText(source) === router) {
        const method = node.expression.name.text;
        const path = node.arguments[0];
        assert(path && ts.isStringLiteral(path), 'Custom route paths must be static literals');
        assert(httpMethods.some(candidate => candidate === method), `Unsupported registration method ${method}`);
        expected.push(`${method} ${path.text}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    assert(expected.length > 0, `${router} inventory must not be empty`);
    const actual = Object.entries(customRouterExtensions[index].contract.paths).flatMap(([path, item]) =>
      httpMethods.filter(method => item?.[method]).map(method => `${method} ${path}`));
    assert.deepEqual(actual.sort(), expected.sort(), `${router} source and documentation drifted`);
  }
});

test('all custom response examples satisfy the generated schemas and security schemes exist', () => {
  let examples = 0;
  for (const extension of customRouterExtensions) {
    for (const relative of Object.keys(extension.contract.paths)) {
      const path = `/api/v1${extension.mountPath === '/' ? '' : extension.mountPath}${relative}`;
      const pointer = path.replaceAll('~', '~0').replaceAll('/', '~1');
      const item = document.paths?.[path];
      assert(item, `Missing composed path ${path}`);
      for (const method of httpMethods) {
        const operation = item[method];
        if (!operation) continue;
        for (const requirement of operation.security ?? []) {
          for (const scheme of Object.keys(requirement)) assert(document.components?.securitySchemes?.[scheme]);
        }
        for (const [status, response] of Object.entries(operation.responses ?? {})) {
          if ('$ref' in response) continue;
          for (const [mime, media] of Object.entries(response.content ?? {})) {
            if (!media || typeof media !== 'object' || !('example' in media) || media.example === undefined) continue;
            const encodedMime = mime.replaceAll('~', '~0').replaceAll('/', '~1');
            const validate = ajv.getSchema(`example-contracts#/paths/${pointer}/${method}/responses/${status}/content/${encodedMime}/schema`);
            assert(validate, `Missing ${method} ${path} ${status} schema`);
            assert(validate(media.example), ajv.errorsText(validate.errors));
            examples++;
          }
        }
      }
    }
  }
  assert(examples >= 26, 'All four custom operations and middleware failures must have examples');
});

test('custom prefixes preserve framework and both app mounts', () => {
  const custom = createExampleAppOpenApiDocument({ apiBasePath: '/example/v2' });
  for (const path of ['/models', '/custom-router/foo', '/custom-router/bar', '/foo2', '/bar2']) {
    assert(custom.paths?.[`/example/v2${path}`], path);
  }
  assert(custom.paths?.['/health/ready']);
  assert.equal(custom.paths?.['/api/v1/foo2'], undefined);
});

test('consumer contracts cannot replace framework operations or reuse operation IDs', () => {
  assert.throws(() => createGaiaOpenApiDocument({ extensions: [{
    id: 'collision', mountPath: '/models', contract: {
      router: 'Collision', paths: { '/': { get: {
        operationId: 'exampleCollision', responses: { 200: { description: 'Collision' } },
      } } },
    },
  }] }), /duplicate|conflict/i);
  assert.throws(() => createGaiaOpenApiDocument({ extensions: [
    ...customRouterExtensions,
    { id: 'duplicate-operation', mountPath: '/another-example', contract: {
      router: 'DuplicateOperation', paths: { '/': { get: {
        operationId: 'exampleAppGetFoo2', responses: { 200: { description: 'Duplicate operation ID' } },
      } } },
    } },
  ] }), /duplicate|conflict/i);
});

test('offline imports do not read application configuration or open network connections', () => {
  const factory = new URL('../../openapi/createExampleAppOpenApiDocument.js', import.meta.url).href;
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import net from 'node:net';
    import http from 'node:http';
    import https from 'node:https';
    const forbid = () => { throw new Error('Offline contract generation attempted network access'); };
    net.Socket.prototype.connect = forbid;
    http.request = forbid;
    https.request = forbid;
    globalThis.fetch = forbid;
    const { createExampleAppOpenApiDocument } = await import(${JSON.stringify(factory)});
    const document = createExampleAppOpenApiDocument();
    process.stdout.write(JSON.stringify(Boolean(document.paths['/api/v1/foo2'])));
  `], {
    cwd: fileURLToPath(root), timeout: 30_000, windowsHide: true, stdio: 'pipe', encoding: 'utf8',
    env: { ...process.env, GAIA_FRAMEWORK_CONFIG_DIR: '/must-not-read', GAIA_CONFIG: '{invalid', NODE_ENV: 'production' },
  });
  assert.equal(output, 'true', 'Custom contract missing');
});

test('generated YAML/JSON are equivalent and deterministic', () => {
  const jsonPath = new URL('build/openapi/openapi.json', root);
  const yamlPath = new URL('build/openapi/openapi.yaml', root);
  const before = [readFileSync(jsonPath, 'utf8'), readFileSync(yamlPath, 'utf8')];
  execFileSync(process.execPath, ['build/openapi/generate.js'], { cwd: fileURLToPath(root), windowsHide: true, stdio: 'pipe' });
  assert.deepEqual([readFileSync(jsonPath, 'utf8'), readFileSync(yamlPath, 'utf8')], before);
  assert.deepEqual(load(before[1]), JSON.parse(before[0]));
});
