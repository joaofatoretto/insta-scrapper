// O JSON Schema que o modelo vê de cada tool do MCP, enxuto: o cliente o carrega inteiro, e cada chave custa tokens.
import { z } from 'zod';

type JsonSchema = { type: 'object'; properties?: Record<string, object>; required?: string[]; [k: string]: unknown };

/**
 * Entrada de uma tool em JSON Schema, sem os tetos de tamanho (maxLength, maxItems) nem $schema. Os tetos são guardas contra uma
 * entrada enorme e continuam valendo na validação da chamada; o que o modelo precisa saber está na descrição do campo.
 */
export function toolInputJsonSchema(input: unknown): JsonSchema {
  if (input === undefined) return { type: 'object', properties: {} };
  const schema = z.toJSONSchema(input as z.ZodType, {
    target: 'draft-7',
    io: 'input',
    override: ({ jsonSchema }) => {
      delete jsonSchema.maxLength;
      delete jsonSchema.maxItems;
    },
  });
  delete schema.$schema;
  return schema as JsonSchema;
}
