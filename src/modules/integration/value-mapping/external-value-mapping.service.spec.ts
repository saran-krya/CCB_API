import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ExternalValueMappingError, listValuesOf, mergeListValues } from './external-value-mapping.service';
import { buildValueMappingService, fakeLov } from './testing/value-mapping-test-doubles';

const ACTOR = { kind: 'user', id: 7, roleNames: [] } as never;
const MM = 'master_meters';
const SM = 'sub_meters';

/** What Supabase sends today: BTU / DN20 / M-BUS / kWh. */
const SUPABASE = { meterType: 'BTU', meterSize: 'DN20', communicationType: 'M-BUS', unitOfMeasure: 'kWh' };

describe('ExternalValueMappingService — what a source\'s words mean in CCB\'s lists', () => {
  describe('an UNMAPPED word (the Supabase "BTU" case)', () => {
    it('is reported with the word and the reason — it is NOT guessed to be "thermal-energy", and nothing is created', async () => {
      const lov = fakeLov();
      const listed = lov.entries.length;
      const { service } = buildValueMappingService(lov);

      const { fields, problems } = await service.resolve(1, MM, SUPABASE);

      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatchObject({ field: 'meterType', externalValue: 'BTU', reason: 'unmapped' });
      expect(problems[0].message).toMatch(/Meter type "BTU" has no mapping for this source/);
      expect(problems[0].message).toMatch(/then retry\.$/);
      expect(fields.meterType).toBe('BTU'); // left exactly as sent — never turned into a CCB code
      expect(fields.meterType).not.toBe('thermal-energy');
      // the lists are only ever read: no value was added
      expect(lov.entries).toHaveLength(listed);
      expect(lov.entries.map((entry) => entry.code)).not.toContain('btu');
    });

    it('a record with an unmapped word fails as ONE error that names every such word (and is not a BadRequest: the data is not wrong)', async () => {
      const { service } = buildValueMappingService();
      const { problems } = await service.resolve(1, MM, { meterType: 'BTU', meterSize: 'DN999', communicationType: 'Zigbee' });

      const error = new ExternalValueMappingError(problems);
      expect(problems.map((problem) => problem.field)).toEqual(['meterType', 'meterSize', 'communicationType']);
      expect(error.message).toContain('"BTU"');
      expect(error.message).toContain('"DN999"');
      expect(error.message).toContain('"Zigbee"');
      expect(error).not.toBeInstanceOf(BadRequestException);
    });
  });

  describe('a MAPPED word', () => {
    it('resolves to the mapping\'s CCB code — and the other words, which are already list values, resolve as they always did', async () => {
      const { service } = buildValueMappingService();
      await service.create(1, { entityType: MM, fieldName: 'meterType', externalValue: 'BTU', lovCode: 'thermal-energy' }, ACTOR);

      const { fields, problems } = await service.resolve(1, MM, SUPABASE);

      expect(problems).toEqual([]);
      expect(fields).toEqual({ meterType: 'thermal-energy', meterSize: 'dn20', communicationType: 'm-bus', unitOfMeasure: 'kwh' });
    });

    it('is found whatever the case or surrounding spaces of the word ("btu", " BTU ")', async () => {
      const { service } = buildValueMappingService();
      await service.create(1, { entityType: MM, fieldName: 'meterType', externalValue: 'BTU', lovCode: 'thermal-energy' }, ACTOR);

      for (const word of ['btu', ' BTU ', 'Btu']) {
        const { fields, problems } = await service.resolve(1, MM, { meterType: word });
        expect(problems).toEqual([]);
        expect(fields.meterType).toBe('thermal-energy');
      }
    });

    it('beats a direct match: an administrator\'s statement about what a word means is followed even where the word is also a list value', async () => {
      const { service } = buildValueMappingService();
      await service.create(1, { entityType: MM, fieldName: 'meterType', externalValue: 'Other', lovCode: 'thermal-energy' }, ACTOR);

      expect((await service.resolve(1, MM, { meterType: 'Other' })).fields.meterType).toBe('thermal-energy');
    });

    it('belongs to ONE source and ONE kind of meter: another source, or sub meters, still meet "BTU" unmapped', async () => {
      const { service } = buildValueMappingService();
      await service.create(1, { entityType: MM, fieldName: 'meterType', externalValue: 'BTU', lovCode: 'thermal-energy' }, ACTOR);

      expect((await service.resolve(2, MM, { meterType: 'BTU' })).problems).toHaveLength(1);
      expect((await service.resolve(1, SM, { meterType: 'BTU' })).problems).toHaveLength(1);
      expect((await service.resolve(1, MM, { meterType: 'BTU' })).problems).toHaveLength(0);
    });

    it('applies to the field it was made for: the same word in another field is a different word', async () => {
      const { service } = buildValueMappingService();
      await service.create(1, { entityType: MM, fieldName: 'meterType', externalValue: 'BTU', lovCode: 'thermal-energy' }, ACTOR);

      const { problems } = await service.resolve(1, MM, { unitOfMeasure: 'BTU' });
      expect(problems).toEqual([expect.objectContaining({ field: 'unitOfMeasure', reason: 'unmapped' })]);
    });
  });

  describe('an INACTIVE mapping', () => {
    it('is not used: the word is unresolved again, and the reason says the mapping is switched off', async () => {
      const { service } = buildValueMappingService();
      await service.create(1, { entityType: MM, fieldName: 'meterType', externalValue: 'BTU', lovCode: 'thermal-energy', isActive: false }, ACTOR);

      const { fields, problems } = await service.resolve(1, MM, { meterType: 'BTU' });

      expect(problems).toEqual([expect.objectContaining({ reason: 'inactive_mapping' })]);
      expect(problems[0].message).toMatch(/mapped to "thermal-energy", but that mapping is switched off/);
      expect(fields.meterType).toBe('BTU');
    });

    it('does not stop a word that is itself a list value from resolving (DN20 stays DN20)', async () => {
      const { service } = buildValueMappingService();
      await service.create(1, { entityType: MM, fieldName: 'meterSize', externalValue: 'DN20', lovCode: 'dn25', isActive: false }, ACTOR);

      expect((await service.resolve(1, MM, { meterSize: 'DN20' })).fields.meterSize).toBe('dn20');
    });

    it('works again the moment it is switched on', async () => {
      const { service } = buildValueMappingService();
      const created = await service.create(1, { entityType: MM, fieldName: 'meterType', externalValue: 'BTU', lovCode: 'thermal-energy', isActive: false }, ACTOR);
      await service.update(1, created.id, { isActive: true }, ACTOR);

      expect((await service.resolve(1, MM, { meterType: 'BTU' })).fields.meterType).toBe('thermal-energy');
    });
  });

  describe('a mapping to an INVALID LOV code', () => {
    it('cannot be saved: the code must be an existing value of the field\'s list, and a list value is never created', async () => {
      const { service, lov } = buildValueMappingService();

      await expect(service.create(1, { entityType: MM, fieldName: 'meterType', externalValue: 'BTU', lovCode: 'btu' }, ACTOR)).rejects.toThrow(BadRequestException);
      await expect(service.create(1, { entityType: MM, fieldName: 'meterType', externalValue: 'BTU', lovCode: 'btu' }, ACTOR)).rejects.toThrow(/never creates a list value/);
      expect(lov.entries.map((entry) => entry.code)).not.toContain('btu');
      expect(await service.list(1, {})).toEqual([]);
    });

    it('cannot be saved ACTIVE when the code is a list value that is not active, nor into the list of another field', async () => {
      const { service } = buildValueMappingService();

      await expect(service.create(1, { entityType: MM, fieldName: 'meterType', externalValue: 'CHW', lovCode: 'chilled-water' }, ACTOR)).rejects.toThrow(/not active/);
      // a unit of measure code is not a meter type
      await expect(service.create(1, { entityType: MM, fieldName: 'meterType', externalValue: 'BTU', lovCode: 'kwh' }, ACTOR)).rejects.toThrow(/not a value of the meter type list/);
      await expect(service.create(1, { entityType: MM, fieldName: 'meterType', externalValue: 'BTU', lovCategory: 'METER_SIZE', lovCode: 'thermal-energy' }, ACTOR)).rejects.toThrow(/map to the METER_TYPE list/);
    });

    it('a saved mapping whose list value is deactivated LATER is reported, never applied (and the meter is never given a code that is not active)', async () => {
      const lov = fakeLov();
      const { service } = buildValueMappingService(lov);
      await service.create(1, { entityType: MM, fieldName: 'meterType', externalValue: 'BTU', lovCode: 'thermal-energy' }, ACTOR);
      lov.entries.find((entry) => entry.code === 'thermal-energy')!.isActive = false;

      const { fields, problems } = await service.resolve(1, MM, { meterType: 'BTU' });

      expect(problems).toEqual([expect.objectContaining({ field: 'meterType', reason: 'invalid_code' })]);
      expect(problems[0].message).toMatch(/mapped to "thermal-energy", which is not an active value of the meter type list/);
      expect(fields.meterType).toBe('BTU');
    });

    it('a saved mapping whose list value is DELETED later is reported the same way', async () => {
      const lov = fakeLov();
      const { service } = buildValueMappingService(lov);
      await service.create(1, { entityType: MM, fieldName: 'meterType', externalValue: 'BTU', lovCode: 'thermal-energy' }, ACTOR);
      lov.entries.splice(lov.entries.findIndex((entry) => entry.code === 'thermal-energy'), 1);

      expect((await service.resolve(1, MM, { meterType: 'BTU' })).problems).toEqual([expect.objectContaining({ reason: 'invalid_code' })]);
    });

    it('an active mapping cannot be switched on again while its list value is inactive', async () => {
      const lov = fakeLov();
      const { service } = buildValueMappingService(lov);
      const created = await service.create(1, { entityType: MM, fieldName: 'meterType', externalValue: 'BTU', lovCode: 'thermal-energy', isActive: false }, ACTOR);
      lov.entries.find((entry) => entry.code === 'thermal-energy')!.isActive = false;

      await expect(service.update(1, created.id, { isActive: true }, ACTOR)).rejects.toThrow(/not active/);
    });
  });

  describe('existing integrations keep working', () => {
    it('values that already ARE active list values (by code or label, any case) need no mapping and resolve to their code', async () => {
      const { service, mappings } = buildValueMappingService();

      const { fields, problems } = await service.resolve(1, SM, { meterType: 'Water', meterSize: 'DN100', communicationType: 'm-bus', unitOfMeasure: 'KWH' });

      expect(problems).toEqual([]);
      expect(fields).toEqual({ meterType: 'water', meterSize: 'dn100', communicationType: 'm-bus', unitOfMeasure: 'kwh' });
      expect(mappings._rows).toHaveLength(0);
    });

    it('DN80 and DN100 (Supabase) resolve without a mapping, as before', async () => {
      const { service } = buildValueMappingService();
      for (const [word, code] of [['DN80', 'dn80'], ['DN100', 'dn100']]) {
        expect((await service.resolve(1, MM, { meterSize: word })).fields.meterSize).toBe(code);
      }
    });

    it('a word that names a list value that is NOT active is unresolved (an inactive value is not offered, so it is not accepted)', async () => {
      const { service } = buildValueMappingService();
      expect((await service.resolve(1, MM, { meterSize: 'DN150' })).problems).toEqual([expect.objectContaining({ reason: 'unmapped' })]);
    });

    it('blank, absent and non-text values are left to the meter handler: no mapping is looked for', async () => {
      const { service, mappings } = buildValueMappingService();

      const { fields, problems } = await service.resolve(1, MM, { meterType: '  ', meterSize: null, communicationType: { x: 1 }, serialNumber: 'SN-1' });

      expect(problems).toEqual([]);
      expect(fields).toEqual({ meterType: '  ', meterSize: null, communicationType: { x: 1 }, serialNumber: 'SN-1' });
      expect(mappings.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('an entity type that is not a meter is not touched', async () => {
      const { service } = buildValueMappingService();
      expect(await service.resolve(1, 'units', { meterType: 'BTU' })).toEqual({ fields: { meterType: 'BTU' }, problems: [] });
    });
  });

  describe('the administrator\'s list of unmapped words', () => {
    it('counts the same word once however many meters send it, and says which meter sent it last', async () => {
      const { service, issues } = buildValueMappingService();
      const { problems } = await service.resolve(1, MM, { meterType: 'BTU' });

      await service.recordIssues(1, MM, problems, 'EXT-1', 10);
      await service.recordIssues(1, MM, problems, 'EXT-2', 10);
      await service.recordIssues(1, MM, problems, 'EXT-3', 11);

      expect(issues._rows).toHaveLength(1);
      expect(issues._rows[0]).toMatchObject({ fieldName: 'meterType', externalValue: 'BTU', reason: 'unmapped', occurrences: 3, lastExternalId: 'EXT-3', lastExecutionId: 11 });
      const listed = await service.listIssues(1, {});
      expect(listed).toEqual([expect.objectContaining({ externalValue: 'BTU', fieldLabel: 'Meter type', lovCategory: 'METER_TYPE', occurrences: 3, reason: 'unmapped' })]);
    });

    it('is per source and per kind of meter', async () => {
      const { service } = buildValueMappingService();
      const { problems } = await service.resolve(1, MM, { meterType: 'BTU' });
      await service.recordIssues(1, MM, problems, 'EXT-1', 1);
      await service.recordIssues(1, SM, problems, 'EXT-1', 1);
      await service.recordIssues(2, MM, problems, 'EXT-1', 1);

      expect(await service.listIssues(1, { entityType: MM })).toHaveLength(1);
      expect(await service.listIssues(1, {})).toHaveLength(2);
      expect(await service.listIssues(2, {})).toHaveLength(1);
    });

    it('saving the mapping clears the word and says how many times it had been met', async () => {
      const { service, issues } = buildValueMappingService();
      const { problems } = await service.resolve(1, MM, { meterType: 'BTU' });
      await service.recordIssues(1, MM, problems, 'EXT-1', 1);
      await service.recordIssues(1, MM, problems, 'EXT-2', 1);

      const saved = await service.create(1, { entityType: MM, fieldName: 'meterType', externalValue: 'btu', lovCode: 'thermal-energy' }, ACTOR);

      expect(saved.clearedOccurrences).toBe(2);
      expect(issues._rows).toHaveLength(0);
      expect(await service.listIssues(1, {})).toEqual([]);
    });

    it('a word that became resolvable some other way (the list gained the value) drops off the list when it is read', async () => {
      const lov = fakeLov();
      const { service, issues } = buildValueMappingService(lov);
      const { problems } = await service.resolve(1, MM, { meterType: 'BTU' });
      await service.recordIssues(1, MM, problems, 'EXT-1', 1);
      lov.entries.push({ category: 'METER_TYPE', code: 'btu', label: 'BTU', isActive: true });

      expect(await service.listIssues(1, {})).toEqual([]);
      expect(issues._rows).toHaveLength(0);
    });

    it('a word whose mapping is switched off stays on the list with the reason as it is now', async () => {
      const { service } = buildValueMappingService();
      const { problems } = await service.resolve(1, MM, { meterType: 'BTU' });
      await service.recordIssues(1, MM, problems, 'EXT-1', 1);
      await service.create(1, { entityType: MM, fieldName: 'meterType', externalValue: 'BTU', lovCode: 'thermal-energy', isActive: false }, ACTOR);

      expect(await service.listIssues(1, {})).toEqual([expect.objectContaining({ externalValue: 'BTU', reason: 'inactive_mapping' })]);
    });

    it('an administrator can dismiss a word; it leaves the list and the dismissal is audited', async () => {
      const { service, issues, audit } = buildValueMappingService();
      const { problems } = await service.resolve(1, MM, { meterType: 'BTU' });
      await service.recordIssues(1, MM, problems, 'EXT-1', 1);

      await service.dismissIssue(1, issues._rows[0].id, ACTOR);

      expect(issues._rows).toHaveLength(0);
      expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ entityId: 1, newValue: { dismissedUnmappedValue: { entityType: MM, fieldName: 'meterType', externalValue: 'BTU' } } }), undefined, ACTOR);
      await expect(service.dismissIssue(1, 999, ACTOR)).rejects.toThrow(NotFoundException);
    });
  });

  describe('managing the mappings', () => {
    it('saves the mapping with its list, code, status and author, and answers with what it points at', async () => {
      const { service, audit } = buildValueMappingService();

      const saved = await service.create(1, { entityType: MM, fieldName: 'meterType', externalValue: '  BTU ', lovCode: 'THERMAL-ENERGY' }, ACTOR);

      expect(saved).toMatchObject({ sourceId: 1, entityType: MM, fieldName: 'meterType', fieldLabel: 'Meter type', externalValue: 'BTU', lovCategory: 'METER_TYPE', lovCode: 'thermal-energy', lovLabel: 'Thermal energy', lovCodeActive: true, isActive: true, clearedOccurrences: 0 });
      expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ entityId: 1, action: 'CREATE' }), undefined, ACTOR);
    });

    it('refuses the same word twice for a field of a source (case aside), and an unknown source', async () => {
      const { service } = buildValueMappingService();
      await service.create(1, { entityType: MM, fieldName: 'meterType', externalValue: 'BTU', lovCode: 'thermal-energy' }, ACTOR);

      await expect(service.create(1, { entityType: MM, fieldName: 'meterType', externalValue: 'btu', lovCode: 'water' }, ACTOR)).rejects.toThrow(ConflictException);
      await expect(service.create(404, { entityType: MM, fieldName: 'meterType', externalValue: 'BTU', lovCode: 'water' }, ACTOR)).rejects.toThrow(NotFoundException);
      // the same word for the same field is fine on another source, and for the other kind of meter
      await expect(service.create(2, { entityType: MM, fieldName: 'meterType', externalValue: 'BTU', lovCode: 'water' }, ACTOR)).resolves.toBeDefined();
      await expect(service.create(1, { entityType: SM, fieldName: 'meterType', externalValue: 'BTU', lovCode: 'water' }, ACTOR)).resolves.toBeDefined();
    });

    it('changes the CCB value or the status — and only those — and audits what it was and what it became', async () => {
      const { service, audit } = buildValueMappingService();
      const created = await service.create(1, { entityType: MM, fieldName: 'meterType', externalValue: 'BTU', lovCode: 'thermal-energy' }, ACTOR);

      const updated = await service.update(1, created.id, { lovCode: 'other' }, ACTOR);

      expect(updated).toMatchObject({ lovCode: 'other', externalValue: 'BTU', fieldName: 'meterType', isActive: true });
      expect(audit.record).toHaveBeenLastCalledWith(
        expect.objectContaining({ action: 'UPDATE', newValue: { valueMapping: { before: expect.objectContaining({ lovCode: 'thermal-energy' }), after: expect.objectContaining({ lovCode: 'other' }) } } }),
        undefined,
        ACTOR,
      );
      await expect(service.update(1, created.id, {}, ACTOR)).rejects.toThrow(/Nothing to change/);
      await expect(service.update(2, created.id, { isActive: false }, ACTOR)).rejects.toThrow(NotFoundException); // another source's mapping is not reachable
      await expect(service.update(1, created.id, { lovCode: 'nope' }, ACTOR)).rejects.toThrow(/not a value of the meter type list/);
    });

    it('lists by entity type, field and status, and flags a mapping whose list value is no longer active', async () => {
      const lov = fakeLov();
      const { service } = buildValueMappingService(lov);
      await service.create(1, { entityType: MM, fieldName: 'meterType', externalValue: 'BTU', lovCode: 'thermal-energy' }, ACTOR);
      await service.create(1, { entityType: SM, fieldName: 'meterSize', externalValue: 'DN20', lovCode: 'dn20', isActive: false }, ACTOR);
      lov.entries.find((entry) => entry.code === 'thermal-energy')!.isActive = false;

      expect(await service.list(1, {})).toHaveLength(2);
      expect(await service.list(1, { entityType: SM })).toEqual([expect.objectContaining({ externalValue: 'DN20' })]);
      expect(await service.list(1, { isActive: true })).toEqual([expect.objectContaining({ externalValue: 'BTU', lovCodeActive: false })]);
      expect(await service.list(1, { fieldName: 'meterType' })).toHaveLength(1);
      await expect(service.list(404, {})).rejects.toThrow(NotFoundException);
    });

    it('deletes a mapping (audited), after which its word is unresolved again', async () => {
      const { service, audit } = buildValueMappingService();
      const created = await service.create(1, { entityType: MM, fieldName: 'meterType', externalValue: 'BTU', lovCode: 'thermal-energy' }, ACTOR);

      await service.remove(1, created.id, ACTOR);

      expect(audit.record).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'DELETE' }), undefined, ACTOR);
      expect((await service.resolve(1, MM, { meterType: 'BTU' })).problems).toHaveLength(1);
      await expect(service.remove(1, created.id, ACTOR)).rejects.toThrow(NotFoundException);
    });
  });

  describe('the words as the source sent them (kept beside the CCB codes)', () => {
    it('listValuesOf keeps the four list words exactly as sent, trimmed, and nothing else', () => {
      expect(listValuesOf({ ...SUPABASE, serialNumber: 'SN-1', meterMake: 'Kamstrup' })).toEqual({ meterType: 'BTU', meterSize: 'DN20', communicationType: 'M-BUS', unitOfMeasure: 'kWh' });
      expect(listValuesOf({ meterType: '  BTU ', meterSize: ' ', unitOfMeasure: null })).toEqual({ meterType: 'BTU' });
      expect(listValuesOf({ serialNumber: 'SN-1' })).toBeNull();
    });

    it('mergeListValues replaces what was sent, forgets what was sent blank and keeps what was not sent', () => {
      const kept = { meterType: 'BTU', meterSize: 'DN20', unitOfMeasure: 'kWh' };

      expect(mergeListValues(kept, { meterType: 'Heat' })).toEqual({ meterType: 'Heat', meterSize: 'DN20', unitOfMeasure: 'kWh' });
      expect(mergeListValues(kept, { meterSize: '' })).toEqual({ meterType: 'BTU', unitOfMeasure: 'kWh' });
      expect(mergeListValues(kept, { serialNumber: 'SN-1' })).toEqual(kept);
      expect(mergeListValues(null, { serialNumber: 'SN-1' })).toBeNull();
      expect(mergeListValues({ meterType: 'BTU' }, { meterType: null })).toBeNull();
      expect(mergeListValues(undefined, { meterType: 'BTU' })).toEqual({ meterType: 'BTU' });
    });
  });
});
