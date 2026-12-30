// @ts-check
// 後台帳號驗證：帳號存在 SQLite users 表，密碼以 scrypt 加鹽雜湊。
// 要改接 LDAP／AD／SSO 時，改寫 authenticate() 並維持相同的回傳格式即可（見 README「改接其他驗證系統」）
const crypto = require('crypto');
const { promisify } = require('util');
const db = require('../config/db');

/** @type {(password: string, salt: Buffer, keylen: number, options: crypto.ScryptOptions) => Promise<Buffer>} */
const scrypt = promisify(crypto.scrypt);

const N = 32768;
const R = 8;
const P = 1;
const KEY_LEN = 32;
const MAX_MEM = 64 * 1024 * 1024;
const PASSWORD_MIN = 10;
const PASSWORD_MAX = 128;
const ACCOUNT_PATTERN = /^[A-Za-z0-9._@-]{2,64}$/;

/**
 * @typedef {{ name: string, manageUnitName: string }} Profile
 * @typedef {{ account: string, role: 'admin' | 'user', name: string, manageUnitName: string, password_hash: string | null, token_version: number }} UserRow
 */

/**
 * @param {string} password
 * @returns {Promise<string>}
 */
async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, KEY_LEN, { N, r: R, p: P, maxmem: MAX_MEM });
  return ['scrypt', N, R, P, salt.toString('base64'), key.toString('base64')].join('$');
}

/**
 * @param {string} password
 * @param {string} stored
 * @returns {Promise<boolean>}
 */
async function verifyPassword(password, stored) {
  const [scheme, n, r, p, salt, key] = stored.split('$');
  if (scheme !== 'scrypt' || !salt || !key) return false;
  const expected = Buffer.from(key, 'base64');
  const actual = await scrypt(password, Buffer.from(salt, 'base64'), expected.length, {
    N: Number(n), r: Number(r), p: Number(p), maxmem: MAX_MEM,
  });
  return crypto.timingSafeEqual(actual, expected);
}

// 帳號不存在時也做一次同成本的比對，讓回應時間無法分辨帳號是否存在
const dummyHash = hashPassword(crypto.randomBytes(16).toString('hex'));

/**
 * @param {string} account
 * @returns {UserRow | undefined}
 */
function findUser(account) {
  return /** @type {UserRow | undefined} */ (
    db.prepare('SELECT * FROM users WHERE account = ? COLLATE NOCASE').get(account)
  );
}

/**
 * 驗證帳號密碼；帳密錯誤回傳 null，服務故障則丟出例外
 * @param {string} account
 * @param {string} password
 * @returns {Promise<Profile | null>}
 */
async function authenticate(account, password) {
  const user = findUser(account);
  const usable = password.length <= PASSWORD_MAX ? password : '';
  const ok = await verifyPassword(usable, user?.password_hash || (await dummyHash));
  if (!user || !user.password_hash || !ok) return null;
  return { name: user.name || '', manageUnitName: user.manageUnitName || '' };
}

/**
 * @param {unknown} account
 * @returns {string | null} 錯誤訊息，null 表示正確
 */
function accountError(account) {
  return typeof account === 'string' && ACCOUNT_PATTERN.test(account)
    ? null
    : '帳號須為 2～64 字，只能用英文字母、數字與 . _ @ -';
}

/**
 * @param {unknown} password
 * @returns {string | null} 錯誤訊息，null 表示正確
 */
function passwordError(password) {
  return typeof password === 'string' && password.length >= PASSWORD_MIN && password.length <= PASSWORD_MAX
    ? null
    : `密碼須為 ${PASSWORD_MIN}～${PASSWORD_MAX} 字`;
}

/**
 * 新增帳號；帳號已存在（不分大小寫）回傳 false
 * @param {{ account: string, password: string, role: 'admin' | 'user', name: string, manageUnitName: string }} input
 * @returns {Promise<boolean>}
 */
async function createUser({ account, password, role, name, manageUnitName }) {
  const hash = await hashPassword(password);
  const info = db
    .prepare(
      `INSERT INTO users (account, role, name, manageUnitName, password_hash)
       SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM users WHERE account = ? COLLATE NOCASE)`
    )
    .run(account, role, name, manageUnitName, hash, account);
  return info.changes === 1;
}

/**
 * 設定新密碼；token_version 加一，該帳號先前的登入全部失效
 * @param {string} account
 * @param {string} password
 * @returns {Promise<boolean>}
 */
async function setPassword(account, password) {
  const hash = await hashPassword(password);
  const info = db
    .prepare('UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE account = ? COLLATE NOCASE')
    .run(hash, account);
  return info.changes === 1;
}

module.exports = { authenticate, findUser, createUser, setPassword, accountError, passwordError };
