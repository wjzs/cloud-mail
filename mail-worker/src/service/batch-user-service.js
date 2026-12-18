import BizError from '../error/biz-error';
import orm from '../entity/orm';
import user from '../entity/user';
import account from '../entity/account';
import roleService from './role-service';
import cryptoUtils from '../utils/crypto-utils';
import emailUtils from '../utils/email-utils';
import accountService from './account-service';
import reqUtils from '../utils/req-utils';
import { isDel } from '../const/entity-const';
import { eq } from 'drizzle-orm';
import { t } from '../i18n/i18n';
import dayjs from 'dayjs';

// 单次批量创建上限，防止一次请求打爆 Worker（子请求/CPU 时间有限）
const MAX_BATCH = 200;

/**
 * [custom] 批量创建邮箱账号（对齐 BillionMail 的快速批量添加体验）。
 *
 * 支持两种写法混用：
 *   1. 带域名：user1@example.com、user2@example.org
 *   2. 纯用户名：user1、user2 —— 统一落到 selectedDomain 指定的域名
 *
 * 也支持区间展开：sales{1-20}@example.com，省去手写 20 行。
 */
const batchUserService = {

	/**
	 * 把用户输入的原始文本解析成邮箱地址数组。
	 * 去重（大小写不敏感）、跳过空行与注释行、保留出现顺序。
	 */
	parseInput(rawText, selectedDomain) {
		if (typeof rawText !== 'string' || !rawText.trim()) {
			return { emails: [], invalid: [], duplicated: 0 };
		}

		const domain = (selectedDomain || '').trim().replace(/^@/, '');
		const invalid = [];
		const seen = new Set();
		const emails = [];
		let duplicated = 0;

		// 逗号 / 分号 / 空格 / 制表符 也视作分隔符，方便从表格里整列粘贴
		const lines = rawText.split(/[\r\n,;\t]+/);

		for (const rawLine of lines) {
			// 允许 # 或 // 开头写注释
			const line = rawLine.replace(/(^|\s)(#|\/\/).*$/, '').trim();
			if (!line) continue;

			let candidates;
			const rangeMatch = line.match(/^(.*?)\{(\d+)-(\d+)\}(.*)$/);
			if (rangeMatch) {
				candidates = this.expandRange(rangeMatch);
			} else {
				candidates = [line];
			}

			for (const candidate of candidates) {
				const normalized = this.normalizeEmail(candidate, domain);
				if (!normalized) {
					invalid.push(candidate);
					continue;
				}
				const key = normalized.toLowerCase();
				if (seen.has(key)) {
					duplicated += 1;
					continue;
				}
				seen.add(key);
				emails.push(normalized);
			}
		}

		return { emails, invalid, duplicated };
	},

	/**
	 * 展开 sales{1-20}@example.com 这类区间写法。
	 * 数字位数保持不变（1-9 补不补零跟随左边界，例如 01-09 会补零）。
	 */
	expandRange(match) {
		const [, prefix, startText, endText, suffix] = match;
		const start = Number(startText);
		const end = Number(endText);

		if (!Number.isInteger(start) || !Number.isInteger(end) || end < start) {
			return [match[0]];
		}

		// 防止 {1-999999} 这种把内存打爆
		if (end - start > MAX_BATCH) {
			throw new BizError(t('batchRangeTooLarge', { max: MAX_BATCH }));
		}

		const padTo = startText.length > 1 && startText.startsWith('0') ? startText.length : 0;
		const result = [];
		for (let i = start; i <= end; i++) {
			const num = padTo ? String(i).padStart(padTo, '0') : String(i);
			result.push(`${prefix}${num}${suffix}`);
		}
		return result;
	},

	/**
	 * 补齐域名并做基础格式校验，不合法返回 null。
	 */
	normalizeEmail(input, domain) {
		const value = String(input).trim().toLowerCase();
		if (!value) return null;

		let email;
		if (value.includes('@')) {
			const parts = value.split('@');
			if (parts.length !== 2) return null;
			email = value;
		} else {
			if (!domain) return null;
			email = `${value}@${domain}`;
		}

		const localPart = email.split('@')[0];
		if (!localPart || localPart.length > 64) return null;
		if (!/^[a-z0-9._%+-]+$/i.test(localPart)) return null;
		if (localPart.startsWith('.') || localPart.endsWith('.') || localPart.includes('..')) return null;

		const emailDomain = emailUtils.getDomain(email);
		if (!emailDomain || !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(emailDomain)) return null;

		return email;
	},

	/**
	 * 批量创建。只做「校验 → 哈希 → 批量入库」，逐条返回结果，
	 * 部分失败不影响其它条目（BillionMail 也是这个语义）。
	 */
	async batchAdd(c, params) {
		const { text, domain, password, overwritePassword } = params;
		let type = params.type;

		const allowedDomains = c.env.domain;
		if (!Array.isArray(allowedDomains) || allowedDomains.length === 0) {
			throw new BizError(t('noDomainVariable'));
		}

		const { emails, invalid, duplicated } = this.parseInput(text, domain);

		if (emails.length === 0) {
			throw new BizError(t('batchEmptyInput'));
		}

		if (emails.length > MAX_BATCH) {
			throw new BizError(t('batchTooMany', { max: MAX_BATCH }));
		}

		if (password && password.length < 6) {
			throw new BizError(t('pwdMinLength'));
		}

		// 校验域名是否在当前部署允许的域名列表内
		const domainCheckFailed = [];
		const validEmails = [];
		for (const email of emails) {
			const emailDomain = emailUtils.getDomain(email);
			if (!allowedDomains.includes(emailDomain)) {
				domainCheckFailed.push({ email, reason: t('notEmailDomain') });
			} else {
				validEmails.push(email);
			}
		}

		if (validEmails.length === 0) {
			return {
				total: emails.length,
				created: 0,
				skipped: 0,
				failed: domainCheckFailed.length,
				duplicated,
				invalid,
				results: domainCheckFailed
			};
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

		// 一次性查出已存在的账号，避免逐条查询（批量性能关键）
		const existingRows = await orm(c)
			.select({ email: account.email, isDel: account.isDel, userId: account.userId })
			.from(account)
			.all();

		const existingMap = new Map();
		for (const row of existingRows) {
			existingMap.set(row.email.toLowerCase(), row);
		}

		const defaultPassword = password || cryptoUtils.genRandomPwd(10);
		const now = dayjs().format('YYYY-MM-DD HH:mm:ss');
		const activeIp = reqUtils.getIp(c);
		const { os, browser, device } = reqUtils.getUserAgent(c);

		const results = [...domainCheckFailed];
		const userRows = [];
		const accountRows = [];

		for (const email of validEmails) {
			const existing = existingMap.get(email.toLowerCase());

			if (existing) {
				// 已存在：默认跳过。勾选 overwritePassword 时重置这些账号的密码，方便「补齐旧账号」。
				if (overwritePassword && existing.isDel !== isDel.DELETE && password) {
					const { salt, hash } = await cryptoUtils.hashPassword(password);
					await orm(c)
						.update(user)
						.set({ password: hash, salt })
						.where(eq(user.userId, existing.userId))
						.run();
					results.push({ email, status: 'updated', reason: t('batchPwdReset') });
				} else {
					results.push({
						email,
						status: 'skipped',
						reason: existing.isDel === isDel.DELETE ? t('isDelUser') : t('isRegAccount')
					});
				}
				continue;
			}

			const { salt, hash } = await cryptoUtils.hashPassword(defaultPassword);
			userRows.push({
				email,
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
			results.push({ email, status: 'created' });
		}

		if (userRows.length > 0) {
			// D1 对单条 SQL 的绑定参数数量有上限（约 100 个），
			// user 表插入 10 列 → 每批最多 9 行；account 表 4 列 → 每批最多 20 行。
			const USER_CHUNK = 9;
			const ACCOUNT_CHUNK = 20;

			for (let i = 0; i < userRows.length; i += USER_CHUNK) {
				const chunk = userRows.slice(i, i + USER_CHUNK);
				const inserted = await orm(c).insert(user).values(chunk).returning().all();
				for (const row of inserted) {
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
		}

		const created = results.filter(item => item.status === 'created').length;
		const updated = results.filter(item => item.status === 'updated').length;
		const skipped = results.filter(item => item.status === 'skipped').length;

		return {
			total: emails.length,
			created,
			updated,
			skipped: skipped + duplicated,
			failed: results.filter(item => item.status === 'failed').length + invalid.length,
			duplicated,
			invalid,
			password: created > 0 || updated > 0 ? defaultPassword : undefined,
			results
		};
	}
};

export default batchUserService;
