import { plainToInstance, Transform } from 'class-transformer';
import { IsBoolean, IsOptional, validate } from 'class-validator';
import { MeterAssignmentQueryDto } from '../../modules/meter/dto/meter-assignment.dto';
import { MeterUnitsOverviewQueryDto } from '../../modules/meter/dto/meter.dto';
import { queryBoolean } from './query-boolean.transform';

// the way the application converts every request (main.ts): implicit conversion, which turns the text "false" into the boolean TRUE
const OPTIONS = { enableImplicitConversion: true } as const;

class Probe {
  @IsOptional()
  @Transform(queryBoolean)
  @IsBoolean()
  flag?: boolean;
}

const parse = async <T extends object>(cls: new () => T, plain: Record<string, unknown>) => {
  const instance = plainToInstance(cls, plain, OPTIONS);
  const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
  return { instance, errors };
};

describe('queryBoolean (a boolean query parameter, read from what the client really sent)', () => {
  it('"false" is false — not true, which is what implicit conversion alone would make of it', async () => {
    const { instance, errors } = await parse(Probe, { flag: 'false' });
    expect(errors).toHaveLength(0);
    expect(instance.flag).toBe(false);
  });

  it('"true" is true, and a real boolean (a JSON body) is kept', async () => {
    expect((await parse(Probe, { flag: 'true' })).instance.flag).toBe(true);
    expect((await parse(Probe, { flag: true })).instance.flag).toBe(true);
    expect((await parse(Probe, { flag: false })).instance.flag).toBe(false);
  });

  it('anything else is refused, never read as true', async () => {
    for (const bad of ['maybe', '1', '0', 'yes', '']) {
      const { errors } = await parse(Probe, { flag: bad });
      expect(errors.length).toBeGreaterThan(0);
    }
  });

  it('a parameter that is not sent stays undefined (no filter)', async () => {
    const { instance, errors } = await parse(Probe, {});
    expect(errors).toHaveLength(0);
    expect(instance.flag).toBeUndefined();
  });
});

describe('the meter list filters that are booleans', () => {
  it('assignments: active=false means the ENDED assignments (it used to mean the open ones)', async () => {
    expect((await parse(MeterAssignmentQueryDto, { active: 'false' })).instance.active).toBe(false);
    expect((await parse(MeterAssignmentQueryDto, { active: 'true' })).instance.active).toBe(true);
    expect((await parse(MeterAssignmentQueryDto, {})).instance.active).toBeUndefined();
  });

  it('assignments: commissioned=false means the ones NOT commissioned', async () => {
    expect((await parse(MeterAssignmentQueryDto, { commissioned: 'false' })).instance.commissioned).toBe(false);
    expect((await parse(MeterAssignmentQueryDto, { commissioned: 'true' })).instance.commissioned).toBe(true);
  });

  it('units: hasSubMeter=false means the units WITHOUT a meter (the ones a meter can still be mapped to)', async () => {
    expect((await parse(MeterUnitsOverviewQueryDto, { hasSubMeter: 'false' })).instance.hasSubMeter).toBe(false);
    expect((await parse(MeterUnitsOverviewQueryDto, { hasSubMeter: 'true' })).instance.hasSubMeter).toBe(true);
  });

  it('a value that is neither "true" nor "false" is refused (400) on every one of them', async () => {
    expect((await parse(MeterAssignmentQueryDto, { active: 'maybe' })).errors.length).toBeGreaterThan(0);
    expect((await parse(MeterAssignmentQueryDto, { commissioned: 'maybe' })).errors.length).toBeGreaterThan(0);
    expect((await parse(MeterUnitsOverviewQueryDto, { hasSubMeter: 'maybe' })).errors.length).toBeGreaterThan(0);
  });

  it('assignments: the new endReason filter accepts only the three ways an assignment ends', async () => {
    for (const reason of ['unmapped', 'replaced', 'remapped']) {
      expect((await parse(MeterAssignmentQueryDto, { endReason: reason })).errors).toHaveLength(0);
    }
    expect((await parse(MeterAssignmentQueryDto, { endReason: 'bogus' })).errors.length).toBeGreaterThan(0);
    // the "All" entry of a dropdown arrives as an empty string: no filter
    expect((await parse(MeterAssignmentQueryDto, { endReason: '' })).errors).toHaveLength(0);
  });
});
