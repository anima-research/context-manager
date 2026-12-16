import type { ContentBlock, NormalizedRequest } from '@animalabs/membrane';

const object = (value: object, json: (key: string, value: unknown) => string | undefined): string => {
  const fields: string[] = [];
  for (const [key, inner] of Object.entries(value)) {
    const text = json(key, inner);
    if (text !== undefined) fields.push(`${JSON.stringify(key)}:${text}`);
  }
  return `{${fields.join(',')}}`;
};

/**
 * JSON.stringify for requests that repeat each other's blocks and fields, as
 * recall-curve variants repeat the canonical's: each block, and each field
 * beside the messages (the tools, the system prompt), is turned into JSON
 * once while this lives. The text is JSON.stringify's own for the request,
 * with each block as `form` gives it. What it was given must not change.
 */
export class SharedRequestJson {
  private readonly written = new Map<unknown, string | undefined>();

  constructor(private readonly form: (block: ContentBlock) => ContentBlock = (block) => block) {}

  of(request: NormalizedRequest): string {
    return object(request, (field, value) => field !== 'messages'
      ? this.once(value, value)
      : `[${request.messages.map((message) => object(message, (key, inner) => key !== 'content'
        ? JSON.stringify(inner)
        : `[${message.content.map((block) => this.once(block, this.form(block))).join(',')}]`)).join(',')}]`);
  }

  private once(key: unknown, value: unknown): string | undefined {
    if (!this.written.has(key)) this.written.set(key, JSON.stringify(value));
    return this.written.get(key);
  }
}
