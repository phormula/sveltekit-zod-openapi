import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { generateOpenApiSpec } from "../dist/index.js";

// A real SvelteKit-shaped fixture exercises method-scoped inference and schema loading.
test("generates OpenAPI 3.1 directly from route handlers, schemas and options", async () => {
  const previous = process.cwd();
  const fixture = mkdtempSync(path.join(previous, ".openapi-fixture-"));
  try {
    process.chdir(fixture);
    mkdirSync("src/routes/(api)/shops/[shopId]", { recursive: true });
    mkdirSync("src/lib", { recursive: true });
    writeFileSync(
      "src/lib/schemas.ts",
      `import {z} from 'zod';
      export const z_id = z.uuid();
      export const z_createRequest = z.strictObject({ name: z.string().min(1).transform(s => s.toUpperCase()) });
      export const z_created = z.object({ id: z.uuid(), name: z.string().nullable() });
      export const z_updated = z.object({ success: z.literal(true) });
      export const z_denied = z.object({ message: z.string() });
    `
    );
    writeFileSync(
      "src/routes/(api)/shops/[shopId]/+server.ts",
      `
      import { z_id, z_createRequest } from '$lib/schemas.ts';
      /**
       * @auth true
       * @responseSchema z_created - 201 from $lib/schemas.ts
       * @responseSchema z_denied - 403 from $lib/schemas.ts
       * @response 201 Created
       */
      export const POST = async (event) => {
        z_id.parse(event.params.shopId);
        const body = await parseJsonBody(event.request, z_createRequest);
        return json(await createShop(body), { status: 201 });
      };
      /**
       * @auth false
       * @responseSchema z_updated - 200 from $lib/schemas.ts
       */
      export const PUT = async (event) => {
        z_id.parse(event.params.shopId);
        return json({ success: true });
      };
    `
    );
    const spec = await generateOpenApiSpec("src/routes/(api)", {
      routesDir: "src/routes/(api)",
      outputPath: "swagger.json",
      openapiVersion: "3.1.0",
      servers: [{ url: "/" }],
      pathParameterSchema: z.uuid(),
      securitySchemes: {
        bearerAuth: { type: "http", scheme: "bearer" },
        oauth2: {
          type: "oauth2",
          flows: {
            authorizationCode: {
              authorizationUrl: "/authorize",
              tokenUrl: "/token",
              scopes: { read: "Read" },
              "x-usePkce": "SHA-256"
            }
          }
        }
      },
      securityRequirements: [{ bearerAuth: [] }, { oauth2: ["read"] }],
      errorResponseSchema: z.object({ code: z.string(), message: z.string() }),
      defaultErrorResponses: ({ hasRequestBody }) =>
        hasRequestBody ? { 422: "Invalid input" } : {},
      generateExamples: false,
      strictSchemas: true
    });
    assert.equal(spec.openapi, "3.1.0");
    assert.deepEqual(spec.servers, [{ url: "/" }]);
    const { post, put } = spec.paths["/shops/{shopId}"];
    assert.equal(post.parameters[0].schema.format, "uuid");
    assert.deepEqual(post.security, [{ bearerAuth: [] }, { oauth2: ["read"] }]);
    assert.equal(put.security, undefined);
    assert.equal(put.requestBody, undefined);
    const input = post.requestBody.content["application/json"];
    assert.equal(input.schema.properties.name.type, "string");
    assert.equal(input.schema.additionalProperties, false);
    assert.equal(input.example, undefined);
    assert.equal(post.responses["200"], undefined);
    assert.equal(
      post.responses["201"].content["application/json"].schema.properties.id.format,
      "uuid"
    );
    assert.deepEqual(
      post.responses["201"].content["application/json"].schema.properties.name.type,
      ["string", "null"]
    );
    assert.ok(post.responses["422"].content["application/json"].schema.properties.code);
    assert.equal(
      post.responses["403"].content["application/json"].schema.properties.code,
      undefined
    );
  } finally {
    process.chdir(previous);
    rmSync(fixture, { recursive: true, force: true });
  }
});
