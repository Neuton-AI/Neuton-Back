import { ZodError, type z } from 'zod';

function inputType(input: unknown): string {
  if (input === null) return 'null';
  if (Array.isArray(input)) return 'array';
  if (Number.isNaN(input)) return 'nan';
  if (input instanceof Date) return 'date';
  return typeof input;
}

function legacyType(issue: { expected: string; input?: unknown }) {
  if (issue.expected === 'int')
    return { expected: 'integer', received: 'float' };
  return { expected: issue.expected, received: inputType(issue.input) };
}

function stringValidation(format: string): string {
  return format === 'guid' ? 'uuid' : format;
}

function invalidValue(
  issue: Pick<z.core.$ZodIssueInvalidValue, 'input' | 'values'>,
) {
  const { input, values } = issue;
  const [expected] = values;
  if (values.length === 1) {
    return {
      code: 'invalid_literal',
      received: input,
      expected,
      message: `Invalid literal value, expected ${String(expected)}`,
    };
  }
  const options = values.map((value) => String(value));
  const choices = options.map((option) => `'${option}'`).join(' | ');
  if (typeof input === 'string') {
    return {
      code: 'invalid_enum_value',
      options,
      received: input,
      message: `Invalid enum value. Expected ${choices}, received '${input}'`,
    };
  }
  const received = inputType(input);
  const message =
    received === 'undefined'
      ? 'Required'
      : `Expected ${choices}, received ${received}`;
  return { code: 'invalid_type', expected: choices, received, message };
}

function boundsMessage(
  issue: z.core.$ZodRawIssue<z.core.$ZodIssueTooSmall | z.core.$ZodIssueTooBig>,
): string | undefined {
  const lower = issue.code === 'too_small';
  const bound = lower ? issue.minimum : issue.maximum;
  const range = lower ? 'at least' : 'at most';
  if (issue.origin === 'string' || issue.origin === 'array') {
    const noun = issue.origin === 'string' ? 'String' : 'Array';
    const unit = issue.origin === 'string' ? 'character(s)' : 'element(s)';
    const comparison = issue.exact ? 'exactly' : range;
    return `${noun} must contain ${comparison} ${bound} ${unit}`;
  }
  if (issue.origin === 'number') {
    const direction = lower ? 'greater' : 'less';
    const comparison = issue.inclusive
      ? `${direction} than or equal to`
      : `${direction} than`;
    return `Number must be ${comparison} ${bound}`;
  }
  return undefined;
}

function legacyMessage(issue: z.core.$ZodRawIssue): string | undefined {
  switch (issue.code) {
    case 'invalid_type': {
      if (issue.expected === 'date' && issue.input instanceof Date)
        return 'Invalid date';
      const { expected, received } = legacyType(issue);
      if (received === 'undefined') return 'Required';
      return `Expected ${expected}, received ${received}`;
    }
    case 'invalid_format':
      if (issue.format === 'regex') return 'Invalid';
      return `Invalid ${stringValidation(issue.format)}`;
    case 'invalid_value':
      return invalidValue(issue).message;
    case 'unrecognized_keys':
      return `Unrecognized key(s) in object: ${issue.keys.map((key) => `'${key}'`).join(', ')}`;
    case 'invalid_union':
    case 'custom':
      return 'Invalid input';
    case 'not_multiple_of':
      return `Number must be a multiple of ${issue.divisor}`;
    case 'too_small':
    case 'too_big':
      return boundsMessage(issue);
    case 'invalid_element':
    case 'invalid_key':
      return undefined;
  }
}

function publicIssue(
  issue: z.core.$ZodIssue,
  parentPath: PropertyKey[] = [],
): object {
  const path = [...parentPath, ...issue.path];
  const { code, message } = issue;
  const base = { code, message, path };

  switch (issue.code) {
    case 'invalid_type':
      if (issue.expected === 'date' && issue.input instanceof Date) {
        return { ...base, code: 'invalid_date' };
      }
      return { ...base, ...legacyType(issue) };
    case 'invalid_format':
      return {
        ...base,
        code: 'invalid_string',
        validation: stringValidation(issue.format),
      };
    case 'invalid_value':
      return { ...invalidValue(issue), message, path };
    case 'unrecognized_keys':
      return { ...base, keys: issue.keys };
    case 'invalid_union':
      return {
        ...base,
        unionErrors: issue.errors.map((branch) => ({
          issues: branch.map((child) => publicIssue(child, path)),
          name: 'ZodError',
        })),
      };
    case 'too_small':
      return {
        ...base,
        minimum: issue.minimum,
        type: issue.origin,
        inclusive: issue.inclusive,
        exact: issue.exact ?? false,
      };
    case 'too_big':
      return {
        ...base,
        maximum: issue.maximum,
        type: issue.origin,
        inclusive: issue.inclusive,
        exact: issue.exact ?? false,
      };
    case 'not_multiple_of':
      return { ...base, multipleOf: issue.divisor };
    case 'custom':
    case 'invalid_element':
    case 'invalid_key':
      return base;
  }
}

function omitInput(issue: z.core.$ZodIssue): z.core.$ZodIssue {
  const safeIssue = { ...issue };
  Reflect.deleteProperty(safeIssue, 'input');
  if (safeIssue.code === 'invalid_union' && safeIssue.inclusive !== false) {
    return {
      ...safeIssue,
      errors: safeIssue.errors.map((branch) => branch.map(omitInput)),
    };
  }
  return safeIssue;
}

export class RequestValidationError extends ZodError {
  readonly details: object[];

  constructor(issues: z.core.$ZodIssue[]) {
    super(issues.map(omitInput));
    this.details = issues.map((issue) => publicIssue(issue));
  }
}

const NULL_BYTE_MESSAGE = 'Null bytes are not allowed';

function collectNullByteIssues(
  value: unknown,
  path: PropertyKey[],
  issues: z.core.$ZodIssue[],
  seen: WeakSet<object>,
): void {
  if (typeof value === 'string') {
    if (value.includes('\u0000')) {
      issues.push({
        code: 'custom',
        path: [...path],
        message: NULL_BYTE_MESSAGE,
      });
    }
    return;
  }
  if (value === null || typeof value !== 'object') {
    return;
  }
  if (seen.has(value)) {
    return;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      collectNullByteIssues(value[index], [...path, index], issues, seen);
    }
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (key.includes('\u0000')) {
      issues.push({
        code: 'custom',
        path: [...path, key],
        message: NULL_BYTE_MESSAGE,
      });
    }
    collectNullByteIssues(entry, [...path, key], issues, seen);
  }
}

export function parseRequest<Schema extends z.ZodType>(
  schema: Schema,
  input: unknown,
): z.output<Schema> {
  const nullByteIssues: z.core.$ZodIssue[] = [];
  collectNullByteIssues(input, [], nullByteIssues, new WeakSet<object>());
  if (nullByteIssues.length > 0) {
    throw new RequestValidationError(nullByteIssues);
  }
  const result = schema.safeParse(input, {
    reportInput: true,
    error: legacyMessage,
  });
  if (!result.success) throw new RequestValidationError(result.error.issues);
  return result.data;
}
