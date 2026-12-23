export const PASSWORD_MIN_LEN = 8;
export const PASSWORD_MAX_LEN = 128;

export const WEAK_PASSWORDS = new Set([
  'admin123',
  'password',
  'password123',
  '12345678',
  '123456789',
  'qwerty123',
  '11111111',
  '00000000',
  'abc12345',
  'iloveyou',
  'admin@123',
  'welcome1',
]);

export function validatePassword(password: string): void {
  if (password.length < PASSWORD_MIN_LEN || password.length > PASSWORD_MAX_LEN) {
    throw new Error(`密码长度须为 ${PASSWORD_MIN_LEN}-${PASSWORD_MAX_LEN} 位`);
  }
  if (WEAK_PASSWORDS.has(password.toLowerCase())) {
    throw new Error('密码过于常见，请更换更强的密码');
  }
}
