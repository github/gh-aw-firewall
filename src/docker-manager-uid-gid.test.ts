import {
  getSafeHostUid,
  getSafeHostGid,
  getRealUserHome,
} from './host-env';
import * as fs from 'fs';
import { withEnv } from './services/service-test-setup.test-utils';

// Mock execa module
// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('execa', () => require('./test-helpers/mock-execa.test-utils').execaMockFactory());

describe('docker-manager UID/GID utilities', () => {
  describe('validateIdNotInSystemRange (via getSafeHostUid)', () => {
    const originalGetuid = process.getuid;

    afterEach(() => {
      process.getuid = originalGetuid;
    });

    it('should return 1000 for system UIDs (0-999)', () => {
      // Test via SUDO_UID path which calls validateIdNotInSystemRange
      process.getuid = () => 0;
      for (const uid of ['0', '1', '13', '999']) {
        expect(withEnv({ SUDO_UID: uid }, getSafeHostUid)).toBe('1000');
      }
    });

    it('should return the UID as-is for regular users (>= 1000)', () => {
      process.getuid = () => 0;
      for (const uid of ['1000', '1001', '65534']) {
        expect(withEnv({ SUDO_UID: uid }, getSafeHostUid)).toBe(uid);
      }
    });
  });

  describe('getSafeHostUid', () => {
    const originalGetuid = process.getuid;

    afterEach(() => {
      process.getuid = originalGetuid;
    });

    it('should return 1000 when SUDO_UID is a system UID', () => {
      process.getuid = () => 0; // Running as root
      expect(withEnv({ SUDO_UID: '13' }, getSafeHostUid)).toBe('1000');
    });

    it('should return SUDO_UID when it is a regular user UID', () => {
      process.getuid = () => 0; // Running as root
      expect(withEnv({ SUDO_UID: '1001' }, getSafeHostUid)).toBe('1001');
    });

    it('should return 1000 when SUDO_UID is 0', () => {
      process.getuid = () => 0; // Running as root
      expect(withEnv({ SUDO_UID: '0' }, getSafeHostUid)).toBe('1000');
    });

    it('should return 1000 when running as root without SUDO_UID', () => {
      process.getuid = () => 0;
      expect(withEnv({ SUDO_UID: undefined }, getSafeHostUid)).toBe('1000');
    });

    it('should return 1000 for non-root system UID', () => {
      process.getuid = () => 13; // proxy user
      expect(withEnv({ SUDO_UID: undefined }, getSafeHostUid)).toBe('1000');
    });

    it('should return the UID when running as regular user', () => {
      process.getuid = () => 1001;
      expect(withEnv({ SUDO_UID: undefined }, getSafeHostUid)).toBe('1001');
    });

    it('should return 1000 when SUDO_UID is not a valid number', () => {
      process.getuid = () => 0; // Running as root
      expect(withEnv({ SUDO_UID: 'not-a-number' }, getSafeHostUid)).toBe('1000');
    });
  });

  describe('getSafeHostGid', () => {
    const originalGetgid = process.getgid;
    const originalGetuid = process.getuid;

    afterEach(() => {
      process.getgid = originalGetgid;
      process.getuid = originalGetuid;
    });

    it('should return 1000 when SUDO_GID is a system GID', () => {
      process.getgid = () => 0; // Running as root
      expect(withEnv({ SUDO_GID: '13' }, getSafeHostGid)).toBe('1000');
    });

    it('should return SUDO_GID when it is a regular user GID', () => {
      process.getgid = () => 0; // Running as root
      expect(withEnv({ SUDO_GID: '1001' }, getSafeHostGid)).toBe('1001');
    });

    it('should return 1000 when SUDO_GID is 0', () => {
      process.getgid = () => 0; // Running as root
      expect(withEnv({ SUDO_GID: '0' }, getSafeHostGid)).toBe('1000');
    });

    it('should return 1000 when running as root without SUDO_GID', () => {
      process.getgid = () => 0;
      expect(withEnv({ SUDO_GID: undefined }, getSafeHostGid)).toBe('1000');
    });

    it('should return 1000 for a system user with a system GID', () => {
      process.getuid = () => 13; // proxy user
      process.getgid = () => 13; // proxy group
      expect(withEnv({ SUDO_GID: undefined }, getSafeHostGid)).toBe('1000');
    });

    it('should return the GID when running as regular user', () => {
      process.getgid = () => 1001;
      expect(withEnv({ SUDO_GID: undefined }, getSafeHostGid)).toBe('1001');
    });

    it('should return 1000 when SUDO_GID is not a valid number', () => {
      process.getgid = () => 0; // Running as root
      expect(withEnv({ SUDO_GID: 'not-a-number' }, getSafeHostGid)).toBe('1000');
    });
  });

  describe('getRealUserHome', () => {
    const originalGetuid = process.getuid;

    afterEach(() => {
      process.getuid = originalGetuid;
      jest.restoreAllMocks();
    });

    it('should return HOME when running as regular user', () => {
      process.getuid = () => 1001;
      expect(withEnv({ HOME: '/home/testuser' }, getRealUserHome)).toBe('/home/testuser');
    });

    it('should return /root as fallback when HOME is not set and running as root', () => {
      process.getuid = () => 0;
      expect(withEnv({ SUDO_USER: undefined, HOME: undefined }, getRealUserHome)).toBe('/root');
    });

    it('should use HOME as fallback when running as root without SUDO_USER', () => {
      process.getuid = () => 0;
      expect(withEnv({ SUDO_USER: undefined, HOME: '/root' }, getRealUserHome)).toBe('/root');
    });

    it('should look up user home from /etc/passwd when running as root with SUDO_USER (using real root user)', () => {
      // Test with actual /etc/passwd by using 'root' user which always exists
      process.getuid = () => 0;

      // Read actual root home from /etc/passwd (differs by platform: /root on Linux, /var/root on macOS)
      const passwd = fs.readFileSync('/etc/passwd', 'utf-8');
      const rootLine = passwd.split('\n').find(line => line.startsWith('root:'));
      const expectedRootHome = rootLine ? rootLine.split(':')[5] : '/root';

      expect(withEnv({ SUDO_USER: 'root', HOME: '/some/other/path' }, getRealUserHome)).toBe(expectedRootHome);
    });

    it('should fall back to HOME when SUDO_USER not found in /etc/passwd', () => {
      process.getuid = () => 0;
      const home = withEnv({ SUDO_USER: 'nonexistent_user_12345', HOME: '/fallback/home' }, getRealUserHome);
      expect(home).toBe('/fallback/home');
    });

    it('should handle undefined getuid gracefully (using real /etc/passwd)', () => {
      // Simulate environment where process.getuid is undefined (e.g., Windows)
      process.getuid = undefined as any;

      // Read actual root home from /etc/passwd (differs by platform)
      const passwd = fs.readFileSync('/etc/passwd', 'utf-8');
      const rootLine = passwd.split('\n').find(line => line.startsWith('root:'));
      const expectedRootHome = rootLine ? rootLine.split(':')[5] : '/root';

      // With getuid undefined, uid is undefined (falsy), so it attempts passwd lookup
      expect(withEnv({ SUDO_USER: 'root', HOME: '/custom/home' }, getRealUserHome)).toBe(expectedRootHome);
    });
  });

  describe('MIN_REGULAR_UID threshold (via getSafeHostUid)', () => {
    const originalGetuid = process.getuid;

    afterEach(() => {
      process.getuid = originalGetuid;
    });

    it('should treat 1000 as the minimum regular UID threshold', () => {
      process.getuid = () => 0;
      // UID 999 is in system range → returns 1000
      expect(withEnv({ SUDO_UID: '999' }, getSafeHostUid)).toBe('1000');
      // UID 1000 is the first regular UID → returns 1000
      expect(withEnv({ SUDO_UID: '1000' }, getSafeHostUid)).toBe('1000');
    });
  });
});
