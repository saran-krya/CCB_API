import { buildMessage, ValidateBy, ValidationOptions } from 'class-validator';
import { isValidSyncFrequency } from '../sync/sync-frequency';

/**
 * `syncFrequency` must be one the scheduler understands: `manual`, `webhook`, `every_15_minutes`, `hourly`, `daily`, or a cron expression it can compute a next run for (5 fields, or 6 with
 * leading seconds; `@daily`-style aliases and three-letter month / weekday names included). Anything else used to be stored and then silently never run.
 */
export function IsSyncFrequency(validationOptions?: ValidationOptions): PropertyDecorator {
  return ValidateBy(
    {
      name: 'isSyncFrequency',
      validator: {
        validate: (value: unknown) => isValidSyncFrequency(value),
        defaultMessage: buildMessage(
          (eachPrefix) => `${eachPrefix}$property must be manual, webhook, every_15_minutes, hourly, daily, or a valid cron expression such as "0 2 * * *" (daily at 02:00)`,
          validationOptions,
        ),
      },
    },
    validationOptions,
  );
}
