import { SetMetadata } from '@nestjs/common';

export const ALLOW_PENDING_MFA_ENROLLMENT_KEY = 'allowPendingMfaEnrollment';

export const AllowPendingMfaEnrollment = () => SetMetadata(ALLOW_PENDING_MFA_ENROLLMENT_KEY, true);
