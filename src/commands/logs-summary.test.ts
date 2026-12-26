/**
 * Tests for logs-summary command
 */

import { createLogCommandTests } from './test-helpers.test-utils';
import { summaryCommand } from './logs-summary';

createLogCommandTests('summary', summaryCommand, 'markdown', ['pretty']);
