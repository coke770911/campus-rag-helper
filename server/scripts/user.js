// @ts-check
// 建立後台帳號，或重設既有帳號的密碼（第一位管理員、忘記密碼時使用）
// 用法（於 server/ 目錄）：
//   npm run user -- <帳號> [--admin] [--name 姓名] [--unit 單位]
// 密碼會在畫面上詢問（不顯示）；自動化部署可改用環境變數 NEW_USER_PASSWORD
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const readline = require('readline');
const { Writable } = require('stream');
const db = require('../src/config/db');
const { findUser, createUser, setPassword, accountError, passwordError } = require('../src/services/auth');

/**
 * @param {string[]} args
 * @param {string} flag
 * @returns {string}
 */
function option(args, flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? String(args[i + 1] || '') : '';
}

/**
 * @param {string} question
 * @returns {Promise<string>}
 */
function askHidden(question) {
  process.stdout.write(question);
  const muted = new Writable({ write: (_chunk, _enc, cb) => cb() });
  const rl = readline.createInterface({ input: process.stdin, output: muted, terminal: true });
  return new Promise((resolve) => {
    rl.question('', (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolve(answer);
    });
  });
}

async function main() {
  const args = process.argv.slice(2);
  const account = args[0] || '';
  const badAccount = accountError(account);
  if (badAccount) throw new Error(`${badAccount}\n用法：npm run user -- <帳號> [--admin] [--name 姓名] [--unit 單位]`);

  let password = process.env.NEW_USER_PASSWORD || '';
  if (!password) {
    password = await askHidden('密碼：');
    if (password !== (await askHidden('再輸入一次：'))) throw new Error('兩次輸入的密碼不同');
  }
  const badPassword = passwordError(password);
  if (badPassword) throw new Error(badPassword);

  const isAdmin = args.includes('--admin');
  if (findUser(account)) {
    await setPassword(account, password);
    if (isAdmin) db.prepare("UPDATE users SET role = 'admin' WHERE account = ? COLLATE NOCASE").run(account);
    console.log(`已重設「${account}」的密碼${isAdmin ? '並設為管理員' : ''}`);
    return;
  }
  await createUser({
    account,
    password,
    role: isAdmin ? 'admin' : 'user',
    name: option(args, '--name'),
    manageUnitName: option(args, '--unit'),
  });
  console.log(`已建立${isAdmin ? '管理員' : '一般用戶'}「${account}」`);
}

main()
  .catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  })
  .finally(() => db.close());
