import type {
  OpenApiResponse,
  JsDocInfo,
  HttpMethod,
  OpenApiOperation,
  OpenApiSchema,
  OpenApiParameter,
  GenerateDocsOptions
} from "./types.js";
import { determineAuthRequirement, getSecurityRequirements } from "./authUtils.js";
import type { ZodSchemaInfo } from "./codeParser.js";
import { zodToOpenApiSchema, generateExampleFromZodSchema } from "./zodToOpenApi.js";

/**
 * Generate dynamic OpenAPI schema from example data
 */
export function generateSchemaFromExample(example: unknown) {
  if (!example || typeof example !== "object") {
    return { type: "object", additionalProperties: true };
  }

  const properties: Record<string, { type: string; items?: { type: string } }> = {};
  const exampleObj = example as Record<string, unknown>;

  for (const [key, value] of Object.entries(exampleObj)) {
    if (typeof value === "string") {
      properties[key] = { type: "string" };
    } else if (typeof value === "number") {
      properties[key] = { type: "number" };
    } else if (typeof value === "boolean") {
      properties[key] = { type: "boolean" };
    } else if (Array.isArray(value)) {
      properties[key] = { type: "array", items: { type: "object" } };
    } else if (typeof value === "object" && value !== null) {
      properties[key] = { type: "object" };
    } else {
      properties[key] = { type: "string" };
    }
  }

  return {
    type: "object",
    properties,
    additionalProperties: false
  };
}

/**
 * Build OpenAPI response object with dynamic schema and example
 */
export function buildResponse(
  statusCode: string,
  description: string,
  example: unknown
): OpenApiResponse {
  return {
    description,
    content: {
      "application/json": {
        schema: generateSchemaFromExample(example),
        example
      }
    }
  };
}

/**
 * Build standard HTTP responses with dynamic examples
 */
export function buildStandardResponses(info: JsDocInfo): Record<string, OpenApiResponse> {
  const defaultOkExample = { message: "Success" };
  const defaultErrorExample = { error: "Invalid request" };

  return {
    "200": buildResponse(
      "200",
      info.responses?.["200"] || "Successful response",
      info.examples?.["200"] || defaultOkExample
    ),
    "400": buildResponse(
      "400",
      info.responses?.["400"] || "Bad request",
      info.examples?.["400"] || defaultErrorExample
    ),
    "500": buildResponse(
      "500",
      info.responses?.["500"] || "Server error",
      info.examples?.["500"] || { error: "Internal server error" }
    )
  };
}

/**
 * Build authentication-related responses
 */
export function buildAuthResponses(info: JsDocInfo): Record<string, OpenApiResponse> {
  return {
    "401": buildResponse(
      "401",
      info.responses?.["401"] || "Unauthorized - Invalid or missing authentication",
      info.examples?.["401"] || { error: "Unauthorized" }
    ),
    "403": buildResponse(
      "403",
      info.responses?.["403"] || "Forbidden",
      info.examples?.["403"] || { error: "Forbidden" }
    )
  };
}

/**
 * Build responses for additional status codes found in examples
 */
export function buildAdditionalResponses(info: JsDocInfo): Record<string, OpenApiResponse> {
  const responses: Record<string, OpenApiResponse> = {};

  const statuses = new Set([
    ...Object.keys(info.examples || {}),
    ...Object.keys(info.responses || {})
  ]);
  for (const statusCode of statuses) {
    if (/^\d{3}$/.test(statusCode) && !["200", "400", "500"].includes(statusCode)) {
      responses[statusCode] = buildResponse(
        statusCode,
        info.responses?.[statusCode] || getStatusDescription(statusCode),
        info.examples?.[statusCode] ?? {}
      );
    }
  }

  return responses;
}

/**
 * Get standard HTTP status descriptions
 */
export function getStatusDescription(statusCode: string): string {
  const descriptions: Record<string, string> = {
    "200": "OK",
    "201": "Created",
    "204": "No Content",
    "400": "Bad Request",
    "401": "Unauthorized",
    "403": "Forbidden",
    "404": "Not Found",
    "409": "Conflict",
    "415": "Unsupported media type",
    "422": "Unprocessable Entity",
    "429": "Rate limited",
    "500": "Internal Server Error",
    "503": "Service unavailable"
  };

  return descriptions[statusCode] || `HTTP ${statusCode}`;
}

/**
 * Build complete OpenAPI operation from JSDoc info and extracted examples
 */
export function buildOperationFromInfo(
  httpMethod: HttpMethod,
  info: JsDocInfo,
  routePath?: string,
  zodSchemaInfo?: ZodSchemaInfo,
  zodResponseSchemas?: ZodSchemaInfo[],
  options?: GenerateDocsOptions,
  hasJsonRequestBody = false
): OpenApiOperation {
  const supportsBody = httpMethod === "POST" || httpMethod === "PUT" || httpMethod === "PATCH";
  const requestExample = info.examples?.["request"];
  const wantsBody =
    supportsBody && (Boolean(zodSchemaInfo) || requestExample !== undefined || hasJsonRequestBody);

  const requiresAuth = determineAuthRequirement(httpMethod, routePath, info, options?.authResolver);
  const allResponses = {
    ...buildStandardResponses(info),
    ...(requiresAuth ? buildAuthResponses(info) : {}),
    ...buildAdditionalResponses(info)
  };
  const defaults =
    options?.defaultErrorResponses?.({
      method: httpMethod,
      path: routePath,
      hasRequestBody: wantsBody,
      requiresAuth
    }) ?? {};
  for (const [status, description] of Object.entries(defaults)) {
    if (!/^[45]\d{2}$/.test(status)) continue;
    if (!allResponses[status] || !info.responses?.[status]) {
      allResponses[status] = buildResponse(
        status,
        info.responses?.[status] || description,
        info.examples?.[status] ?? {}
      );
    }
  }
  if (options?.errorResponseSchema) {
    for (const [status, response] of Object.entries(allResponses)) {
      if (/^[45]\d{2}$/.test(status)) {
        allResponses[status] = schemaResponse(
          options.errorResponseSchema,
          response.description,
          info.examples?.[status],
          options
        );
      }
    }
  }
  // Explicit response schemas must override generic auth/error and example-based responses.
  const schemas = zodResponseSchemas ?? [];
  const responses = buildResponsesFromZodSchemas(
    schemas,
    allResponses,
    info.examples,
    info.responses,
    options
  );
  const explicitSuccess =
    schemas.some((schema) => schema.statusCode?.startsWith("2")) ||
    Object.keys(info.responses ?? {}).some((status) => /^2\d{2}$/.test(status));
  const declares200 =
    schemas.some((schema) => schema.statusCode === "200") || info.responses?.["200"] !== undefined;
  if (explicitSuccess && !declares200) delete responses["200"];
  if (options?.generateExamples === false) {
    for (const [status, response] of Object.entries(responses)) {
      if (info.examples?.[status] === undefined)
        delete response.content["application/json"].example;
    }
  }

  const operation: OpenApiOperation = {
    summary: info.summary || `Handler for ${httpMethod} request`,
    description: info.description,
    ...(info.tags && info.tags.length > 0 ? { tags: info.tags } : {}),
    responses
  };

  const pathParameters = extractPathParameters(routePath, options);
  if (pathParameters.length > 0) {
    operation.parameters = pathParameters;
  }

  if (requiresAuth) {
    operation.security =
      options?.securityRequirements ?? getSecurityRequirements(options?.securitySchemes);
  }

  if (wantsBody) {
    if (zodSchemaInfo) {
      operation.requestBody = buildRequestBodyFromZodSchema(zodSchemaInfo, options, requestExample);
    } else {
      const example = requestExample ?? {};
      operation.requestBody = {
        required: true,
        content: {
          "application/json": {
            schema:
              requestExample === undefined
                ? { type: "object", additionalProperties: true }
                : generateSchemaFromExample(example),
            ...(options?.generateExamples !== false || requestExample !== undefined
              ? { example }
              : {})
          }
        }
      };
    }
  }

  return operation;
}

function extractPathParameters(
  routePath?: string,
  options?: GenerateDocsOptions
): OpenApiParameter[] {
  if (!routePath) return [];
  return [...routePath.matchAll(/\{([^}]+)\}/g)].map(([, name]) => {
    const schema = options?.pathParameterSchemas?.[name] ?? options?.pathParameterSchema;
    return {
      name,
      in: "path",
      required: true,
      schema: schema ? convertSchema(schema, options, "input") : { type: "string" }
    };
  });
}

function convertSchema(
  schema: NonNullable<ZodSchemaInfo["schema"]>,
  options?: GenerateDocsOptions,
  io: "input" | "output" = "output"
): OpenApiSchema {
  return zodToOpenApiSchema(schema, {
    version: options?.openapiVersion,
    io,
    strict: options?.strictSchemas
  });
}

function schemaResponse(
  schema: NonNullable<ZodSchemaInfo["schema"]>,
  description: string,
  explicitExample?: unknown,
  options?: GenerateDocsOptions
): OpenApiResponse {
  const example =
    explicitExample !== undefined
      ? explicitExample
      : options?.generateExamples === false
        ? undefined
        : generateExampleFromZodSchema(schema);
  return {
    description,
    content: {
      "application/json": {
        schema: convertSchema(schema, options),
        ...(example !== undefined ? { example } : {})
      }
    }
  };
}

/**
 * Build responses using Zod response schemas.
 * If jsdocExamples is provided, those examples override Zod-generated ones
 * for matching status codes.
 * If jsdocResponses is provided, those descriptions override auto-generated ones.
 */
function buildResponsesFromZodSchemas(
  zodResponseSchemas: ZodSchemaInfo[],
  defaultResponses: Record<string, OpenApiResponse>,
  jsdocExamples?: Record<string, unknown>,
  jsdocResponses?: Record<string, string>,
  options?: GenerateDocsOptions
): Record<string, OpenApiResponse> {
  const enhancedResponses = { ...defaultResponses };
  for (const ref of zodResponseSchemas) {
    const status =
      ref.statusCode ??
      (ref.schemaName.includes("NotFound")
        ? "404"
        : ref.schemaName.includes("Error")
          ? "400"
          : "200");
    const description = jsdocResponses?.[status] || getStatusDescription(status);
    if (ref.schema) {
      enhancedResponses[status] = schemaResponse(
        ref.schema,
        description,
        jsdocExamples?.[status],
        options
      );
    } else {
      if (options?.strictSchemas) throw new Error(`Zod schema ${ref.schemaName} was not loaded`);
      console.warn(`Zod schema ${ref.schemaName} was not loaded. Using generic example.`);
      enhancedResponses[status] = buildResponse(status, description, jsdocExamples?.[status] ?? {});
    }
  }
  return enhancedResponses;
}

/** Request schemas describe values accepted before transformations. */
function buildRequestBodyFromZodSchema(
  zodSchemaInfo: ZodSchemaInfo,
  options?: GenerateDocsOptions,
  explicitExample?: unknown
) {
  if (zodSchemaInfo.schema) {
    const example =
      explicitExample !== undefined
        ? explicitExample
        : options?.generateExamples === false
          ? undefined
          : generateExampleFromZodSchema(zodSchemaInfo.schema);
    return {
      required: true,
      content: {
        "application/json": {
          schema: convertSchema(zodSchemaInfo.schema, options, "input"),
          ...(example !== undefined ? { example } : {})
        }
      }
    };
  }
  if (options?.strictSchemas)
    throw new Error(`Zod schema ${zodSchemaInfo.schemaName} was not loaded`);
  console.warn(`Zod schema ${zodSchemaInfo.schemaName} was not loaded. Using generic schema.`);
  return {
    required: true,
    content: {
      "application/json": {
        schema: { type: "object", additionalProperties: true },
        ...(options?.generateExamples !== false ? { example: explicitExample ?? {} } : {})
      }
    }
  };
}
