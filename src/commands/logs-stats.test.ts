/**
 * Tests for logs-stats command
 */

import { createLogCommandTests } from './test-helpers.test-utils';
import { statsCommand } from './logs-stats';

createLogCommandTests('stats', statsCommand, 'pretty', ['pretty', 'markdown']);
