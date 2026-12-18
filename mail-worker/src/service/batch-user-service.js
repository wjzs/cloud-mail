import BizError from '../error/biz-error';
import orm from '../entity/orm';
import user from '../entity/user';
import account from '../entity/account';
import roleService from './role-service';
import cryptoUtils from '../utils/crypto-utils';
import emailUtils from '../utils/email-utils';
import accountService from './account-service';
import reqUtils from '../utils/req-utils';
import settingService from './setting-service';
import { isDel } from '../const/entity-const';
import { eq, inArray } from 'drizzle-orm';
import { t } from '../i18n/i18n';
import dayjs from 'dayjs';

// 单次批量创建上限，防止一次请求打爆 Worker（子请求/CPU 时间有限）
const MAX_BATCH = 200;

// D1 对单条 SQL 的绑定参数数量有上限（约 100 个）：
// user 表插入 10 列 -> 每批最多 9 行；account 表 4 列 -> 每批最多 20 行；
// 查询已存在邮箱时按 50 条一批做 IN 查询。
const USER_CHUNK = 9;
const ACCOUNT_CHUNK = 20;
const QUERY_CHUNK = 50;
const RANDOM_LETTERS = 'abcdefghijklmnopqrstuvwxyz';

/**
 * [custom] 批量创建邮箱账号 —— 复刻 BillionMail 的「批量添加」逻辑。
 *
 * BillionMail 的做法（core/internal/service/mail_boxes/mail_boxes.go BatchAdd）：
 *   1. 表单字段：域名 domain、邮箱前缀 prefix、邮箱数量 count（另有配额，本项目无配额概念）
 *   2. 前缀留空时，服务端随机生成 4 位小写字母
 *   3. 前缀只允许 字母 / 数字 / 下划线 / 短横线
 *   4. 第 i 个邮箱 = `{prefix}{i}{2 位随机小写字母}@{domain}`，i 从 0 开始
 *   5. 密码：留空则每个邮箱独立随机 8 位（字母 + 数字）；
 *      传了 password 则所有邮箱共用该密码（6-30 位）
 *   6. 分批入库（BillionMail 每批 100，这里受 D1 参数上限限制按 9 行一批）
 */
const batchUserService = {

	/** 随机 2 位小写字母（BillionMail 用 a-z 的 ASCII 码随机生成） */
	randomLetters(len) {
		let out = '';
		for (let i = 0; i < len; i++) {
			out += RANDOM_LETTERS.charAt(Math.floor(Math.random() * RANDOM_LETTERS.length));
		}
		return out;
	},

	/**
	 * 按 BillionMail 规则生成要创建的邮箱列表。
	 * @param {string} [password] 统一密码；留空时每个邮箱生成独立随机 8 位密码
	 * @param {number|string|null} [length] 固定的用户名总长度；留空走默认规则（前缀 + 序号 + 2 位随机字母）
	 * @returns {Array<{email: string, password: string, localPart: string}>}
	 */
	generate(prefix, count, domain, password, length) {
		let pre = (prefix || '').trim().toLowerCase();
		if (pre && !/^[a-z0-9_-]+$/.test(pre)) {
			throw new BizError(t('batchPrefixInvalid'));
		}
		if (!Number.isInteger(count) || count < 1) {
			throw new BizError(t('batchCountInvalid'));
		}
		if (count > MAX_BATCH) {
			throw new BizError(t('batchTooMany', { max: MAX_BATCH }));
		}

		// 用户名长度：留空 -> 默认规则；否则必须是 1-64 的整数
		let targetLen = null;
		if (length !== undefined && length !== null && length !== '') {
			targetLen = Number(length);
			if (!Number.isInteger(targetLen) || targetLen < 1 || targetLen > 64) {
				throw new BizError(t('batchLengthInvalid'));
			}
		}

		const sharedPwd = typeof password === 'string' ? password.trim() : '';
		const genPwd = () => sharedPwd || cryptoUtils.genRandomPwd(8);

		// 情况 1：按固定总长度生成
		if (targetLen !== null) {
			const list = [];
			if (!pre) {
				// 前缀留空 -> 生成 targetLen 位随机字母，批内去重，撞了重试
				const used = new Set();
				for (let i = 0; i < count; i++) {
					let localPart = '';
					for (let attempt = 0; attempt < 50; attempt++) {
						localPart = this.randomLetters(targetLen);
						if (!used.has(localPart)) break;
					}
					if (used.has(localPart)) {
						// 极短长度下随机空间不够（如长度 2 要 200 个），退化为「序号 + 随机字母」
						const base = String(i);
						if (base.length > targetLen) {
							throw new BizError(t('batchLengthTooShort'));
						}
						localPart = base + this.randomLetters(targetLen - base.length);
					}
					used.add(localPart);
					list.push({ email: `${localPart}@${domain}`, localPart, password: genPwd() });
				}
			} else {
				// 前缀 + 序号，不足 targetLen 的位数用随机字母补齐
				for (let i = 0; i < count; i++) {
					const base = `${pre}${i}`;
					if (base.length > targetLen) {
						throw new BizError(t('batchLengthTooShort'));
					}
					const localPart = base + this.randomLetters(targetLen - base.length);
					list.push({ email: `${localPart}@${domain}`, localPart, password: genPwd() });
				}
			}
			return list;
		}

		// 情况 2：默认规则（BillionMail）—— 前缀留空则随机 4 位小写字母
		if (!pre) {
			pre = this.randomLetters(4);
		}
		const list = [];
		for (let i = 0; i < count; i++) {
			const localPart = `${pre}${i}${this.randomLetters(2)}`;
			list.push({
				email: `${localPart}@${domain}`,
				localPart,
				// 指定了统一密码就用它；否则每个邮箱独立的 8 位随机密码（BillionMail 同款：字母 + 数字）
				password: genPwd()
			});
		}
		return list;
	},

	/**
	 * 批量创建。
	 * 返回创建成功的邮箱 + 密码清单（密码只在此时能看到，需前端提示保存）。
	 */
	async batchAdd(c, params) {
		const { domain, prefix } = params || {};
		let count = Number(params?.count);
		let type = params?.type;
		// 可选统一密码：留空则每个邮箱随机 8 位；填写则校验 6-30 位（与登录/改密规则一致）
		const sharedPassword = typeof params?.password === 'string' ? params.password.trim() : '';
		if (sharedPassword) {
			if (sharedPassword.length < 6) {
				throw new BizError(t('pwdMinLength'));
			}
			if (sharedPassword.length > 30) {
				throw new BizError(t('pwdLengthLimit'));
			}
		}

		const allowedDomains = c.env.domain;
		if (!Array.isArray(allowedDomains) || allowedDomains.length === 0) {
			throw new BizError(t('noDomainVariable'));
		}

		const emailDomain = (domain || '').trim().toLowerCase().replace(/^@/, '');
		if (!emailDomain || !allowedDomains.includes(emailDomain)) {
			throw new BizError(t('notEmailDomain'));
		}

		if (!Number.isInteger(count)) {
			count = 10;
		}

		const generated = this.generate(prefix, count, emailDomain, sharedPassword, params?.length);

		// 用户名长度/内容与注册、添加邮箱保持同一套规则（系统设置里的：邮箱名最少位数、禁用前缀）
		const setting = await settingService.query(c);
		const minPrefixLen = Number(setting.minEmailPrefix) || 0;
		if (minPrefixLen > 0 && generated.some(item => item.localPart.length < minPrefixLen)) {
			throw new BizError(t('minEmailPrefix', { msg: minPrefixLen }));
		}
		// 本地部分不能超过 64 个字符（RFC 5321），超了直接报错而不是入库后收不到信
		if (generated.some(item => item.localPart.length > 64)) {
			throw new BizError(t('emailLengthLimit'));
		}
		const bannedPrefix = Array.isArray(setting.emailPrefixFilter) ? setting.emailPrefixFilter : [];
		if (bannedPrefix.length && generated.some(item => bannedPrefix.some(word => word && item.localPart.includes(word)))) {
			throw new BizError(t('banEmailPrefix'));
		}

		let role;
		if (type === undefined || type === null) {
			role = await roleService.selectDefaultRole(c);
			type = role?.roleId;
		} else {
			role = await roleService.selectById(c, type);
		}
		if (!role) {
			throw new BizError(t('roleNotExist'));
		}

		// 查已存在的账号，按批 IN 查询（避免一次绑定参数过多）
		const existingSet = new Set();
		for (let i = 0; i < generated.length; i += QUERY_CHUNK) {
			const chunkEmails = generated.slice(i, i + QUERY_CHUNK).map(item => item.email);
			const rows = await orm(c)
				.select({ email: account.email })
				.from(account)
				.where(inArray(account.email, chunkEmails))
				.all();
			for (const row of rows) {
				existingSet.add(row.email.toLowerCase());
			}
		}

		const now = dayjs().format('YYYY-MM-DD HH:mm:ss');
		const activeIp = reqUtils.getIp(c);
		const { os, browser, device } = reqUtils.getUserAgent(c);

		const toCreate = [];
		let skipped = 0;
		for (const item of generated) {
			if (existingSet.has(item.email.toLowerCase())) {
				skipped += 1;
				continue;
			}
			toCreate.push(item);
		}

		// 逐条生成 hash（crypto 哈希是异步的，保持原有 hashPassword 逻辑）
		const userRows = [];
		for (const item of toCreate) {
			const { salt, hash } = await cryptoUtils.hashPassword(item.password);
			userRows.push({
				email: item.email,
				password: hash,
				salt,
				type,
				createIp: activeIp,
				activeIp,
				activeTime: now,
				os,
				browser,
				device
			});
		}

		const insertedEmails = [];
		const accountRows = [];

		for (let i = 0; i < userRows.length; i += USER_CHUNK) {
			const chunk = userRows.slice(i, i + USER_CHUNK);
			const inserted = await orm(c).insert(user).values(chunk).returning().all();
			for (const row of inserted) {
				insertedEmails.push(row.email);
				accountRows.push({
					userId: row.userId,
					email: row.email,
					type: row.type,
					name: emailUtils.getName(row.email)
				});
			}
		}

		for (let i = 0; i < accountRows.length; i += ACCOUNT_CHUNK) {
			await accountService.insertList(c, accountRows.slice(i, i + ACCOUNT_CHUNK));
		}

		// 返回创建成功的账号 + 明文密码（密码数据库里是哈希，之后无法还原，必须此时给管理员）
		const createdSet = new Set(insertedEmails.map(e => e.toLowerCase()));
		const items = toCreate
			.filter(item => createdSet.has(item.email.toLowerCase()))
			.map(item => ({ email: item.email, password: item.password }));

		return {
			total: generated.length,
			created: items.length,
			skipped,
			failed: generated.length - items.length, // 实际失败数（插入时抛错会直接 500，这里通常是 0）
			items
		};
	}
};

export default batchUserService;
