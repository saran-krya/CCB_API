import type { TransformFnParams } from 'class-transformer';

/**
 * A boolean QUERY parameter (`?active=false`).
 *
 * The application's ValidationPipe converts implicitly (`enableImplicitConversion`), and for a `boolean` property that is `Boolean(value)` — which makes the text "false" TRUE
 * (and "maybe" true too) before a plain `@Transform(({ value }) => …)` ever runs, so a filter written the obvious way answers `?active=false` with what `?active=true` would
 * (found by the meter-management end-to-end run: the assignment list's `active=false` returned the open assignments). The value the client really sent (`obj[key]`) is therefore
 * what is read here. Only "true" / "false" (or a real boolean, from a JSON body) are accepted; anything else is left exactly as it was, so `@IsBoolean()` refuses it with a 400.
 *
 * Usage: `@IsOptional() @Transform(queryBoolean) @IsBoolean() flag?: boolean;`
 */
export const queryBoolean = ({ obj, key }: TransformFnParams): unknown => {
  const raw = (obj as Record<string, unknown>)[key];
  if (raw === true || raw === 'true') return true;
  if (raw === false || raw === 'false') return false;
  return raw;
};
