import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UpdateCommunityDto } from '../community/dto/create-community.dto';
import { UpdateDevelopmentDto } from '../development/dto/create-development.dto';
import { UpdatePhaseDto } from '../phase/dto/create-phase.dto';
import { UpdatePropertyDto } from '../property/dto/create-property.dto';

/**
 * Phase 1 of the source/status architecture (see docs/SOURCE_REGISTRY_FOUNDATION.md) closed a verified
 * permission-bypass gap: `UpdateXDto extends PartialType(CreateXDto)` used to still carry the inherited,
 * optional `status` field, reachable through the general `EDIT_*`-gated `PATCH /:id` route — bypassing the
 * dedicated `*_STATUS` permission's own endpoint entirely. The app's global ValidationPipe
 * (`whitelist: true, forbidNonWhitelisted: true` — src/main.ts) turns an unrecognized property into a 400,
 * which is what actually enforces this at runtime; these tests exercise that same mechanism directly against
 * each of the four DTOs this applies to (Unit is deliberately excluded — see unit.service.spec.ts's own
 * comment for why it has no equivalent dedicated endpoint to fall back on).
 */
describe('Update*Dto status field removal (the DTO-inheritance gap)', () => {
  const cases: Array<{ name: string; dto: new () => object; validBase: Record<string, unknown> }> = [
    { name: 'UpdateCommunityDto', dto: UpdateCommunityDto, validBase: { name: 'Azizi Rivera', code: 'AZR' } },
    { name: 'UpdateDevelopmentDto', dto: UpdateDevelopmentDto, validBase: { name: 'North', code: 'AZR-N', communityId: 1 } },
    { name: 'UpdatePhaseDto', dto: UpdatePhaseDto, validBase: { name: 'Phase 1', code: 'AZR-N-P1', developmentId: 1 } },
    { name: 'UpdatePropertyDto', dto: UpdatePropertyDto, validBase: { name: 'Tower A', code: 'AZR-T01' } },
  ];

  it.each(cases)('$name: whitelist validation rejects a payload that includes `status`', async ({ dto, validBase }) => {
    const instance = plainToInstance(dto, { ...validBase, status: 'inactive' });
    const errors = await validate(instance as object, { whitelist: true, forbidNonWhitelisted: true });

    expect(errors.some((e) => e.property === 'status' && e.constraints?.whitelistValidation)).toBe(true);
  });

  it.each(cases)('$name: the same payload without `status` is still valid (no regression)', async ({ dto, validBase }) => {
    const instance = plainToInstance(dto, { ...validBase });
    const errors = await validate(instance as object, { whitelist: true, forbidNonWhitelisted: true });

    expect(errors).toEqual([]);
  });

  it.each(cases)('$name: `status` is not a declared property of the class at all', ({ dto }) => {
    const instance = new dto();
    expect(Object.prototype.hasOwnProperty.call(instance, 'status')).toBe(false);
  });
});
