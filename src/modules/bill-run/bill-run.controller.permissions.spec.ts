import 'reflect-metadata';
import { PERMISSION_KEY } from '../../common/decorators/permission.decorator';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { BillRunController } from './bill-run.controller';

/**
 * Who may call which bill-run route (the PermissionGuard lets a caller through when they hold ANY listed code). Pins the access design for a submitter without BILL_RUN_VIEW
 * (Operations: BILLING_READINESS_VIEW + BILL_RUN_SUBMIT): they can start a bill run, preview its validation and read THEIR OWN requests — and nothing of Finance's register or approval.
 */
type Route = keyof BillRunController;
const required = (method: Route): string[] | undefined => Reflect.getMetadata(PERMISSION_KEY, BillRunController.prototype[method]);
const { BILL_RUN_VIEW, BILL_RUN_SUBMIT, BILL_RUN_APPROVE } = ACTION_CODES;

// a user holding exactly these codes may call a route iff one of the route's codes is among them (what PermissionGuard.holdsAnyAction decides)
const verdicts = (methods: readonly Route[], held: readonly string[]): Record<string, boolean> =>
  Object.fromEntries(methods.map((method) => [method, (required(method) ?? []).some((code) => held.includes(code))]));
const all = (methods: readonly Route[], value: boolean): Record<string, boolean> => Object.fromEntries(methods.map((method) => [method, value]));

const OPERATIONS = [BILL_RUN_SUBMIT, ACTION_CODES.BILLING_READINESS_VIEW];
const FINANCE = [BILL_RUN_VIEW, BILL_RUN_APPROVE];

const SUBMITTER_ROUTES: Route[] = ['findMine', 'findMineOne', 'getValidation', 'getRecoveryEligibility', 'submit', 'submitBatch'];
const REGISTER_READS: Route[] = ['findAll', 'findOne', 'getApprovalHistory', 'getMissingBills', 'getBatch', 'getPastBillingOverview', 'getPastBillingOverviewSummary'];
const APPROVAL_ROUTES: Route[] = ['approve', 'reject', 'returnForCorrection'];

describe('BillRunController access', () => {
  it('a submitter may read only their OWN requests, the validation preview and submit — through routes that name BILL_RUN_SUBMIT', () => {
    expect(required('findMine')).toEqual([BILL_RUN_SUBMIT]);
    expect(required('findMineOne')).toEqual([BILL_RUN_SUBMIT]);
    expect(required('getValidation')).toEqual([BILL_RUN_VIEW, BILL_RUN_SUBMIT]);
    expect(required('getRecoveryEligibility')).toEqual([BILL_RUN_VIEW, BILL_RUN_SUBMIT]);
    expect(required('submit')).toEqual([BILL_RUN_SUBMIT]);
    expect(required('submitBatch')).toEqual([BILL_RUN_SUBMIT]);
  });

  it('Operations (no BILL_RUN_VIEW, no BILL_RUN_APPROVE) can start a bill run and track their own', () => {
    expect(verdicts(SUBMITTER_ROUTES, OPERATIONS)).toEqual(all(SUBMITTER_ROUTES, true));
  });

  it('Operations cannot read the register, one bill run, its approval history, its batch, the past-period overview — or approve, reject or return anything', () => {
    expect(verdicts([...REGISTER_READS, ...APPROVAL_ROUTES], OPERATIONS)).toEqual(all([...REGISTER_READS, ...APPROVAL_ROUTES], false));
  });

  it('Finance keeps every read of the register, the previews and the approval routes, exactly as before', () => {
    const routes: Route[] = [...REGISTER_READS, ...APPROVAL_ROUTES, 'getValidation', 'getRecoveryEligibility'];
    expect(verdicts(routes, FINANCE)).toEqual(all(routes, true));
  });

  it('the register reads stay BILL_RUN_VIEW only and approve / reject / return stay BILL_RUN_APPROVE only (no SUBMIT alternative was added)', () => {
    expect(Object.fromEntries(REGISTER_READS.map((method) => [method, required(method)]))).toEqual(Object.fromEntries(REGISTER_READS.map((method) => [method, [BILL_RUN_VIEW]])));
    expect(Object.fromEntries(APPROVAL_ROUTES.map((method) => [method, required(method)]))).toEqual(Object.fromEntries(APPROVAL_ROUTES.map((method) => [method, [BILL_RUN_APPROVE]])));
  });

  it("'mine' is declared before ':id', so it can never be read as a bill run id", () => {
    const order = Object.getOwnPropertyNames(BillRunController.prototype);
    expect(order.indexOf('findMine')).toBeGreaterThan(-1);
    expect(order.indexOf('findMine')).toBeLessThan(order.indexOf('findOne'));
    expect(order.indexOf('findMineOne')).toBeGreaterThan(-1);
    expect(order.indexOf('findMineOne')).toBeLessThan(order.indexOf('findOne'));
  });
});

/**
 * The two BILL_RUN_SUBMIT routes that act on ONE run by id (resubmit, generate missing bills) check OWNERSHIP in the backend: a submitter without BILL_RUN_VIEW (Operations) may act only
 * on the runs they submitted; a caller who can also open the register keeps acting on any run. The controller is built with stand-ins so the real decision runs.
 */
describe('BillRunController — acting on one bill run by id', () => {
  const OWNER = 7;
  const operations = { sub: OWNER, roleIds: [11] } as never;

  // `owns` stands for the service's verdict (BillRunService.assertActorMayActOn is tested on its own, against the run rows): the controller must ASK it with the caller's id and
  // whether they can open the register, and must perform nothing when it refuses.
  function build(opts: { canViewRegister: boolean; owns: boolean }) {
    const billRuns = {
      assertActorMayActOn: jest.fn(async (_id: number, _actor: number | undefined, canView: boolean) => {
        if (!canView && !opts.owns) throw new Error('Bill run not found');
      }),
      resubmit: jest.fn().mockResolvedValue({ id: 99 }),
    };
    const billingManagement = { generateMissingBills: jest.fn().mockResolvedValue({ generated: 1 }) };
    const rolePermissions = { rolesHaveAction: jest.fn().mockResolvedValue(opts.canViewRegister) };
    const controller = new BillRunController(billRuns as never, {} as never, billingManagement as never, rolePermissions as never);
    return { controller, billRuns, billingManagement, rolePermissions };
  }

  it("lets the submitter resubmit and generate missing bills for THEIR OWN run", async () => {
    const { controller, billRuns, billingManagement } = build({ canViewRegister: false, owns: true });

    await controller.resubmit(5, {} as never, operations);
    await controller.generateMissingBills(5, operations);

    expect(billRuns.assertActorMayActOn).toHaveBeenCalledWith(5, OWNER, false);
    expect(billRuns.resubmit).toHaveBeenCalledWith(5, {}, OWNER);
    expect(billingManagement.generateMissingBills).toHaveBeenCalledWith(5, OWNER);
  });

  it("refuses both for a run somebody else submitted, and performs nothing", async () => {
    const { controller, billRuns, billingManagement } = build({ canViewRegister: false, owns: false });

    await expect(controller.resubmit(5, {} as never, operations)).rejects.toThrow('Bill run not found');
    await expect(controller.generateMissingBills(5, operations)).rejects.toThrow('Bill run not found');

    expect(billRuns.resubmit).not.toHaveBeenCalled();
    expect(billingManagement.generateMissingBills).not.toHaveBeenCalled();
  });

  it("a caller who can open the register (BILL_RUN_VIEW) keeps acting on any run — the permission is asked of the LIVE roles, by code", async () => {
    const { controller, billRuns, rolePermissions } = build({ canViewRegister: true, owns: false });

    await controller.resubmit(5, {} as never, operations);

    expect(rolePermissions.rolesHaveAction).toHaveBeenCalledWith([11], BILL_RUN_VIEW, OWNER);
    expect(billRuns.assertActorMayActOn).toHaveBeenCalledWith(5, OWNER, true);
    expect(billRuns.resubmit).toHaveBeenCalled();
  });
});
