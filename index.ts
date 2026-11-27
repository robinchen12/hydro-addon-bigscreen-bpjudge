import {
    Context, Handler, UserModel, db, STATUS, ObjectId, ProblemModel,
    Types, param, SystemModel, SettingModel
} from 'hydrooj';

const TYPE_CONTEST = 30;

// ===== 跨域（CORS）=====
// 大屏经常要在「另一台机器 / 另一个站点」上展示，需要跨域读取 /bigscreen/api/:tid。
// 可在「系统设置」里改：bigscreen.cors
//   '*'（默认）  任意站点都可读取
//   a.com,b.com  只允许这些站点（按 Host 匹配，也可写完整 Origin）
//   off          关闭，不再下发任何跨域头
function corsAllowOrigin(origin?: string): string | null {
    let raw = '';
    try {
        const v = (SystemModel as any).get('bigscreen.cors');
        raw = v === undefined || v === null ? '*' : String(v).trim();
    } catch (e) {
        raw = '*';
    }
    const low = raw.toLowerCase();
    if (!raw || low === 'off' || low === 'none' || low === 'false') return null;
    if (raw === '*') return '*';
    if (!origin) return null;
    let host = origin;
    try {
        host = new URL(origin).host;
    } catch (e) { /* origin 不是合法 URL 时按原值比对 */ }
    const list = raw.split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean);
    return (list.includes(origin) || list.includes(host)) ? origin : null;
}

/** 给响应补上跨域头；返回是否真的下发了 */
function applyCorsHeaders(h: any): boolean {
    const origin = h?.request?.headers?.origin as string | undefined;
    const allow = corsAllowOrigin(origin);
    if (!allow) return false;
    h.response.addHeader('Access-Control-Allow-Origin', allow);
    h.response.addHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    h.response.addHeader('Access-Control-Allow-Headers', 'Accept, Content-Type, X-Requested-With');
    h.response.addHeader('Access-Control-Max-Age', '600');
    // 大屏是实时数据，别让中间层缓存住跨域响应
    h.response.addHeader('Cache-Control', 'no-store');
    return true;
}

interface LiveSubmission {
    _id: ObjectId;
    uid: number;
    uname: string;
    pid: number;
    ptitle: string;
    status: number;
    statusText: string;
    score: number;
    time: Date;
    message: string;
    isAC: boolean;
}

const liveSubmissions: Map<string, LiveSubmission[]> = new Map();
const MAX_SUBMISSIONS = 50;

const CONGRATS_MESSAGES = [
    '恭喜 {uname} 通过了 {ptitle}！🎉',
    '太棒了！{uname} 成功解决了 {ptitle}！🏆',
    '出色表现！{uname} AC了 {ptitle}！✨',
    '厉害！{uname} 通过了 {ptitle}！🎊',
    '牛！{uname} 搞定了 {ptitle}！💪',
    '完美！{uname} 拿下了 {ptitle}！🌟',
    '{uname} 成功攻克 {ptitle}，祝贺！🎯',
    '{uname} 又下一城：{ptitle}！🚀'
];

const ENCOURAGE_MESSAGES = [
    '{uname} 在 {ptitle} 上遇到了挑战，继续加油！💪',
    '{uname} 正在挑战 {ptitle}，不要放弃！🔥',
    '{uname} 在 {ptitle} 上栽了个跟头，再试一次！📈',
    '{uname} 正在努力攻克 {ptitle}，期待你的好消息！⭐',
    '{uname} 对 {ptitle} 发起了冲锋，坚持就是胜利！🎯',
    '{uname} 在 {ptitle} 上还差一点点，加油！✨',
    '失败是成功之母，{uname} 继续挑战 {ptitle}！🌟',
    '{uname} 尝试了 {ptitle}，下一次一定可以！💫'
];

function randomMessage(messages: string[]): string {
    return messages[Math.floor(Math.random() * messages.length)];
}

function getStatusText(status: number): string {
    const statusMap: { [key: number]: string } = {
        0: '等待评测',
        1: '通过 AC',
        2: '编译错误 CE',
        3: '运行错误 RE',
        4: '超出时间限制 TLE',
        5: '超出内存限制 MLE',
        6: '答案错误 WA',
        7: '超出输出限制 OLE',
        8: '格式错误 PE',
        9: '系统错误 SE',
        10: '部分正确 PT'
    };
    return statusMap[status] || `状态${status}`;
}

async function getContestInfo(domainId: string, contestId: ObjectId) {
    try {
        const coll = db.collection('document');
        return await coll.findOne({
            domainId,
            docId: contestId,
            docType: TYPE_CONTEST
        });
    } catch (e) {
        return null;
    }
}

async function getContestScoreboard(domainId: string, contestId: ObjectId, limit = 20) {
    try {
        const docStatusColl = db.collection('document.status');
        const statusDocs = await docStatusColl.find({
            domainId,
            docType: TYPE_CONTEST,
            docId: contestId
        }).toArray();

        const uidSet: Set<number> = new Set();
        for (const status of statusDocs) {
            const uid = status.uid;
            if (uid && uid >= 2) {
                uidSet.add(uid);
            }
        }

        const uids = Array.from(uidSet);
        const userInfo = new Map<number, { uname: string; displayName: string }>();

        for (const uid of uids) {
            try {
                const udoc = await UserModel.getById(domainId, uid);
                userInfo.set(uid, {
                    uname: udoc?.uname || `user${uid}`,
                    displayName: udoc?.displayName || udoc?.uname || `user${uid}`
                });
            } catch (e) {
                userInfo.set(uid, { uname: `user${uid}`, displayName: `user${uid}` });
            }
        }

        const contestDoc = await getContestInfo(domainId, contestId);
        const problemIds: number[] = contestDoc?.pids || [];

        const contestStart = contestDoc?.beginAt?.getTime() || Date.now();

        const recordColl = db.collection('record');

        const userScores = new Map<number, { totalScore: number; solved: number; penaltyTime: number; }>();

        for (const uid of uids) {
            let totalScore = 0;
            let solved = 0;
            let penaltyTime = 0;

            for (const pid of problemIds) {
                try {
                    const records = await recordColl.find({
                        domainId,
                        uid,
                        pid,
                        contest: contestId
                    }).sort({ _id: 1 }).toArray();

                    let bestScore = 0;
                    let solvedThis = false;
                    let timeForThisProblem = 0;

                    for (const record of records) {
                        const score = record.score || 0;
                        if (score > bestScore) {
                            bestScore = score;
                        }
                        if (record.status === STATUS.STATUS_ACCEPTED && !solvedThis) {
                            solvedThis = true;
                            const recordTime = Math.floor((record._id.getTimestamp().getTime() - contestStart) / 1000 / 60);
                            timeForThisProblem = Math.max(0, recordTime);
                        }
                    }

                    if (records.length > 0) {
                        totalScore += bestScore;
                        if (solvedThis) {
                            solved++;
                            penaltyTime += timeForThisProblem;
                        }
                    }
                } catch (e) {
                    // skip problem if error
                }
            }

            userScores.set(uid, { totalScore, solved, penaltyTime });
        }

        const totalProblems = problemIds.length;

        const sortedScores = uids
            .map(uid => {
                const s = userScores.get(uid) || { totalScore: 0, solved: 0, penaltyTime: 0 };
                const info = userInfo.get(uid) || { uname: `user${uid}`, displayName: `user${uid}` };
                return { uid, totalScore: s.totalScore, solved: s.solved, penaltyTime: s.penaltyTime, ...info };
            })
            .sort((a: any, b: any) => {
                if (b.totalScore !== a.totalScore) return b.totalScore - a.totalScore;
                if (b.solved !== a.solved) return b.solved - a.solved;
                return a.penaltyTime - b.penaltyTime;
            })
            .slice(0, limit)
            .map((item: any, index: number) => ({
                rank: index + 1,
                uid: item.uid,
                uname: item.uname,
                displayName: item.displayName,
                totalScore: item.totalScore,
                solved: item.solved,
                totalTime: item.penaltyTime,
                problemCount: totalProblems
            }));

        return sortedScores;
    } catch (e) {
        console.error('[bigscreen] getContestScoreboard error:', e);
        return [];
    }
}

async function buildLiveSubmission(domainId: string, rdoc: any): Promise<LiveSubmission | null> {
    try {
        let uname = `user${rdoc.uid}`;
        try {
            const udoc = await UserModel.getById(domainId, rdoc.uid);
            uname = udoc?.displayName || udoc?.uname || uname;
        } catch (e) {
            console.log('[bigscreen] UserModel.getById failed:', e.message);
        }

        let ptitle = `P${rdoc.pid}`;
        try {
            const pdoc = await ProblemModel.get(domainId, rdoc.pid);
            ptitle = pdoc?.title || ptitle;
        } catch (e) {
            console.log('[bigscreen] ProblemModel.get failed:', e.message);
        }

        const isAC = rdoc.status === STATUS.STATUS_ACCEPTED;
        const messageTemplate = isAC
            ? randomMessage(CONGRATS_MESSAGES)
            : randomMessage(ENCOURAGE_MESSAGES);

        let submitTime: Date;
        try {
            if (rdoc._id && typeof rdoc._id.getTimestamp === 'function') {
                submitTime = rdoc._id.getTimestamp();
            } else {
                submitTime = new Date();
            }
        } catch (e) {
            submitTime = new Date();
        }

        return {
            _id: rdoc._id,
            uid: rdoc.uid,
            uname,
            pid: rdoc.pid,
            ptitle,
            status: rdoc.status,
            statusText: getStatusText(rdoc.status),
            score: rdoc.score || 0,
            time: submitTime,
            message: messageTemplate
                .replace(/{uname}/g, uname)
                .replace(/{ptitle}/g, ptitle),
            isAC
        };
    } catch (e) {
        console.error('[bigscreen] buildLiveSubmission error:', e);
        return null;
    }
}

class BigScreenMainHandler extends Handler {
    async get(domainId: string) {
        const coll = db.collection('document');
        const contests = await coll.find({
            domainId,
            docType: TYPE_CONTEST
        }).sort({ _id: -1 }).limit(20).toArray();

        this.response.template = 'bigscreen_main.html';
        this.response.body = {
            contests,
            domainId
        };
    }
}

class BigScreenContestHandler extends Handler {
    @param('tid', Types.ObjectId)
    async get(domainId: string, tid: ObjectId) {
        const contestDoc = await getContestInfo(domainId, tid);
        let scoreboard: any[] = [];
        let submissions: LiveSubmission[] = [];

        if (contestDoc) {
            scoreboard = await getContestScoreboard(domainId, tid, 200);
            submissions = liveSubmissions.get(`${domainId}-${tid.toString()}`) || [];
        }

        const now = Date.now();
        const beginAt = contestDoc?.beginAt?.getTime() || now;
        const endAt = contestDoc?.endAt?.getTime() || now;
        let contestStatus = 'unknown';
        let remainingTime = 0;

        if (now < beginAt) {
            contestStatus = 'waiting';
            remainingTime = Math.max(0, Math.floor((beginAt - now) / 1000));
        } else if (now >= beginAt && now <= endAt) {
            contestStatus = 'running';
            remainingTime = Math.max(0, Math.floor((endAt - now) / 1000));
        } else {
            contestStatus = 'ended';
            remainingTime = 0;
        }

        this.response.template = 'bigscreen_detail.html';
        this.response.body = {
            contest: contestDoc,
            scoreboard,
            submissions,
            tid: tid.toString(),
            domainId,
            // 用 this.url() 生成：Hydro 会按当前所在「域」自动补 /d/<domainId> 前缀，
            // 换成非默认域后仍然指向正确的比赛，不会 404 / NO DATA
            apiUrl: this.url('bigscreen_api', { tid }),
            listUrl: this.url('bigscreen'),
            contestStatus,
            remainingTime,
            problemCount: contestDoc?.pids?.length || 0,
            contestTitle: contestDoc?.title || '未知比赛'
        };
    }
}

class BigScreenApiHandler extends Handler {
    @param('tid', Types.ObjectId)
    async get(domainId: string, tid: ObjectId) {
        // 跨域读取：必须在写 body 之前把响应头挂上
        applyCorsHeaders(this);

        const scoreboard = await getContestScoreboard(domainId, tid, 200);
        const submissions = liveSubmissions.get(`${domainId}-${tid.toString()}`) || [];
        const contestDoc = await getContestInfo(domainId, tid);

        const now = Date.now();
        const beginAt = contestDoc?.beginAt?.getTime() || now;
        const endAt = contestDoc?.endAt?.getTime() || now;
        let contestStatus = 'unknown';
        let remainingTime = 0;

        if (now < beginAt) {
            contestStatus = 'waiting';
            remainingTime = Math.max(0, Math.floor((beginAt - now) / 1000));
        } else if (now >= beginAt && now <= endAt) {
            contestStatus = 'running';
            remainingTime = Math.max(0, Math.floor((endAt - now) / 1000));
        } else {
            contestStatus = 'ended';
            remainingTime = 0;
        }

        this.response.type = 'application/json';
        this.response.body = {
            success: true,
            domainId,
            scoreboard,
            submissions: submissions.slice(0, 30),
            contestStatus,
            remainingTime,
            contestTitle: contestDoc?.title || '',
            problemCount: contestDoc?.pids?.length || 0,
            updateTime: new Date().toISOString()
        };
    }
}

export async function apply(ctx: Context) {
    ctx.Route('bigscreen', '/bigscreen', BigScreenMainHandler);
    ctx.Route('bigscreen_api', '/bigscreen/api/:tid', BigScreenApiHandler);
    ctx.Route('bigscreen_contest', '/bigscreen/:tid', BigScreenContestHandler);

    ctx.inject(['setting'], (c) => {
        c.setting.SystemSetting(
            SettingModel.Setting(
                'bigscreen', 'bigscreen.cors', '*', 'text',
                '大屏跨域允许的站点',
                '允许跨域读取 /bigscreen/api/:tid 的站点，多个用逗号分隔（按 Host 匹配，也可写完整 Origin）；'
                + '填 * 允许任意站点；填 off 关闭跨域',
            ),
        );
    });

    ctx.on('record/judge', async (rdoc, updated, pdoc) => {
        try {
            if (!rdoc) {
                console.log('[bigscreen] record/judge: rdoc is null/undefined');
                return;
            }

            // 检测 contest ID
            const contestId: ObjectId = rdoc.contest || rdoc.tid || rdoc.cid || null;
            if (!contestId) {
                // 不是比赛中的提交，静默跳过
                return;
            }
            if (rdoc.rejudged) {
                console.log('[bigscreen] record/judge: skipped rejudged record', rdoc._id);
                return;
            }

            const domainId = rdoc.domainId;
            const key = `${domainId}-${contestId.toString()}`;

            console.log('[bigscreen] record/judge: building live submission for contest', key);

            const submission = await buildLiveSubmission(domainId, rdoc);
            if (!submission) return;

            console.log('[bigscreen] record/judge: submission built, isAC=', submission.isAC, 'user=', submission.uname);

            if (!liveSubmissions.has(key)) {
                liveSubmissions.set(key, []);
            }

            const list = liveSubmissions.get(key)!;
            list.unshift(submission);

            if (list.length > MAX_SUBMISSIONS) {
                list.splice(MAX_SUBMISSIONS);
            }

            console.log('[bigscreen] record/judge: submissions count for', key, '=', list.length);
        } catch (e) {
            console.error('[bigscreen] record/judge handler error:', e);
        }
    });

    ctx.i18n.load('zh', {
        bigscreen: '数字大屏',
        BigScreen: '数字大屏',
        'Contest Big Screen': '比赛数字大屏',
        'Live Scoreboard': '实时排行榜',
        'Live Submissions': '实时播报',
        'No contest selected': '请选择一场比赛',
        'Select a contest': '选择比赛'
    });

    console.log('[bigscreen-bpjudge] plugin loaded successfully!');
}
