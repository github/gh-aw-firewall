import * as path from 'path';
import { logger } from '../../logger';
import { preserveIptablesAudit } from '../../docker-manager';
import type { WrapperConfig } from '../../types';
import { writeIncompleteEnclaveAuditMarker } from '../main-action-startup-diagnostics';

export interface EnclaveAuditState {
  complete: boolean;
}

export function preserveEnclaveAudit(
  config: WrapperConfig,
  audit: EnclaveAuditState,
): { error: unknown } | undefined {
  try {
    if (preserveIptablesAudit(config.workDir, config.auditDir) === false) {
      audit.complete = false;
      logger.warn('One or more protected enclave audit artifacts could not be preserved.');
    }
  } catch (error) {
    logger.error('Protected audit recovery failed (role=broker-audit, reason=preservation).');
    return { error };
  }
}

export function markIncompleteEnclaveAudit(config: WrapperConfig, audit: EnclaveAuditState): void {
  if (!audit.complete && config.enclaves?.enabled) {
    const targetAuditDir = config.auditDir || path.join(config.workDir, 'audit');
    try {
      writeIncompleteEnclaveAuditMarker(targetAuditDir);
    } catch (error) {
      logger.warn('Failed to write the incomplete enclave audit marker.', error);
    }
  }
}
