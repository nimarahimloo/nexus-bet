import { COOKIE_NAME, ONE_YEAR_MS } from "@shared/const";
import { TRPCError } from "@trpc/server";
import { getSessionCookieOptions } from "./_core/cookies";
import { systemRouter } from "./_core/systemRouter";
import {
  adminProcedure,
  protectedProcedure,
  publicProcedure,
  router,
} from "./_core/trpc";
import {
  cashoutCrashBet,
  claimPromotion,
  createCrashRound,
  createLocalUser,
  createPasswordResetToken,
  addSportWatchlist,
  getActiveAssets,
  getActiveCrashRound,
  getActiveGameCatalog,
  getActivePromotions,
  getActivityRewardStatus,
  getCrashHistory,
  getLocalCredentialByUsername,
  getNotifications,
  getSportAlertPreferences,
  getSportWatchlist,
  getUnreadNotificationCount,
  markAllNotificationsRead,
  markNotificationRead,
  getOrCreateWalletByUserId,
  getSupportAccountContext,
  getTournamentLeaderboard,
  getTournaments,
  getUserBets,
  getVipSummary,
  getWalletPortfolio,
  getWalletTransactions,
  getWheelHistory,
  claimActivityReward,
  getWheelStatus,
  placeBet,
  placeCrashBet,
  removeSportWatchlist,
  resetLocalPassword,
  spinLuckyWheel,
  touchLocalUser,
  upsertSportAlertPreference,
  getUserRiskProfile,
  setUserRiskProfile,
} from "./db";
import { getWheelSegments } from "./wheel";
import { invokeLLM } from "./_core/llm";
import { rankSmartPicks } from "./aiPicks";
import { z } from "zod";
import { ENV } from "./_core/env";
import {
  createAdminNotification,
  getAdminOverview,
  reviewAdminWalletTransaction,
  updateAdminAssetStatus,
  updateAdminGameStatus,
  updateAdminPromotionStatus,
  upsertAdminAsset,
} from "./adminDb";
import { fetchSportsDetails } from "./sportsFeed";
import { nowPaymentsReadiness } from "./nowpayments";
import { fetchSportsUniverse, SPORTS_DIRECTORY } from "./multiSportsFeed";
import { sdk } from "./_core/sdk";
import {
  createResetCode,
  hashPassword,
  hashResetCode,
  validateLocalCredentials,
  validatePassword,
  validateUsername,
  verifyPassword,
} from "./localAuth";
import {
  executeWalletProviderRequest,
  paymentProviderConfig,
} from "./walletPayments";
import {
  calculateStakeSuggestion,
  normalizeRiskProfile,
  riskProfileValues,
} from "./stakeAssistant";
import {
  RATE_LIMIT_RULES,
  clientIp,
  consumeRateLimit,
  rateLimitKey,
  type RateLimitRule,
} from "./_core/rateLimit";

const localAuthInput = z.object({
  username: z.string().trim().min(3).max(32),
  password: z.string().min(8).max(128),
});

function localAuthError(error: unknown): TRPCError {
  const code = String(error);
  if (code.includes("INVALID_USERNAME"))
    return new TRPCError({
      code: "BAD_REQUEST",
      message:
        "نام کاربری باید ۳ تا ۳۲ کاراکتر انگلیسی، عدد، نقطه، خط تیره یا زیرخط باشد.",
    });
  if (code.includes("INVALID_PASSWORD"))
    return new TRPCError({
      code: "BAD_REQUEST",
      message: "رمز عبور باید بین ۸ تا ۱۲۸ کاراکتر باشد.",
    });
  if (code.includes("INVALID_RESET_TOKEN"))
    return new TRPCError({
      code: "BAD_REQUEST",
      message: "کد بازیابی نامعتبر یا منقضی شده است.",
    });
  if (code.includes("DATABASE_UNAVAILABLE"))
    return new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: "دیتابیس احراز هویت موقتاً در دسترس نیست.",
    });
  return new TRPCError({
    code: "INTERNAL_SERVER_ERROR",
    message: "انجام درخواست احراز هویت ممکن نشد.",
  });
}

/** Throws a user-facing error as soon as the bucket is exhausted. */
async function enforceRateLimit(
  scope: string,
  req: { headers?: any; ip?: string; socket?: any } | undefined,
  rule: RateLimitRule,
  discriminator?: string
) {
  const key = rateLimitKey(scope, clientIp(req as any), discriminator);
  const result = await consumeRateLimit(key, rule);
  if (!result.allowed) {
    const seconds = Math.max(1, Math.ceil(result.retryAfterMs / 1000));
    throw new TRPCError({
      code: "TOO_MANY_REQUESTS",
      message: `تلاش‌های زیاد؛ ${seconds} ثانیه دیگر دوباره تلاش کن.`,
    });
  }
}

const betErrorMessages: Record<string, string> = {
  MARKET_UNAVAILABLE: "این بازار در حال حاضر برای ثبت شرط در دسترس نیست.",
  MARKET_CLOSED: "این مسابقه شروع شده یا بسته شده است.",
  ODDS_STALE: "قیمت این بازار به‌روز نیست؛ صفحه را تازه کن و دوباره تلاش کن.",
  ODDS_CHANGED:
    "ضریب یکی از انتخاب‌ها تغییر کرده است؛ بلیت را دوباره بررسی کن.",
  ODDS_LIMIT_EXCEEDED: "ضریب ترکیبی این بلیت خارج از محدودهٔ مجاز است.",
  INSUFFICIENT_BALANCE: "موجودی کافی نیست.",
  UNSUPPORTED_CURRENCY: "این دارایی برای شرط‌بندی فعال نیست.",
  INVALID_STAKE: "مبلغ شرط معتبر نیست.",
  EMPTY_SELECTIONS: "حداقل یک انتخاب لازم است.",
  TOO_MANY_SELECTIONS: "تعداد انتخاب‌ها بیش از حد مجاز است.",
  DUPLICATE_SELECTION:
    "هر مسابقه فقط می‌تواند یک انتخاب در بلیت داشته باشد.",
  DATABASE_UNAVAILABLE: "سرویس موقتاً در دسترس نیست.",
};

function betError(error: unknown): TRPCError {
  if (error instanceof TRPCError) return error;
  const raw = String(error);
  for (const [code, message] of Object.entries(betErrorMessages)) {
    if (raw.includes(code)) {
      return new TRPCError({
        code:
          code === "DATABASE_UNAVAILABLE"
            ? "SERVICE_UNAVAILABLE"
            : "BAD_REQUEST",
        message,
      });
    }
  }
  return new TRPCError({
    code: "INTERNAL_SERVER_ERROR",
    message: "ثبت بلیت ممکن نشد.",
  });
}

async function createLocalSession(
  ctx: { req: any; res: any },
  user: {
    openId: string;
    name: string | null;
    id: number;
    role: "user" | "admin";
  }
) {
  const token = await sdk.createSessionToken(user.openId, {
    name: user.name ?? "Nexus User",
    expiresInMs: ONE_YEAR_MS,
  });
  ctx.res.cookie(COOKIE_NAME, token, {
    ...getSessionCookieOptions(ctx.req),
    maxAge: ONE_YEAR_MS,
  });
  return {
    id: user.id,
    username: user.name ?? "",
    role: user.role,
    loginMethod: "password" as const,
  };
}

export const appRouter = router({
  system: systemRouter,
  auth: router({
    me: publicProcedure.query(opts => opts.ctx.user),
    localSignup: publicProcedure
      .input(localAuthInput)
      .mutation(async ({ ctx, input }) => {
        try {
          await enforceRateLimit("signup", ctx.req, RATE_LIMIT_RULES.signup);
          const username = validateLocalCredentials(
            input.username,
            input.password
          );
          if (await getLocalCredentialByUsername(username))
            throw new TRPCError({
              code: "CONFLICT",
              message: "این نام کاربری قبلاً ثبت شده است.",
            });
          const user = await createLocalUser({
            username,
            passwordHash: await hashPassword(input.password),
          });
          return { user: await createLocalSession(ctx, user) };
        } catch (error) {
          if (error instanceof TRPCError) throw error;
          throw localAuthError(error);
        }
      }),
    localLogin: publicProcedure
      .input(localAuthInput)
      .mutation(async ({ ctx, input }) => {
        try {
          const username = validateLocalCredentials(
            input.username,
            input.password
          );
          await enforceRateLimit(
            "login",
            ctx.req,
            RATE_LIMIT_RULES.login,
            username
          );
          const record = await getLocalCredentialByUsername(username);
          if (
            !record ||
            !(await verifyPassword(
              input.password,
              record.credential.passwordHash
            ))
          )
            throw new TRPCError({
              code: "UNAUTHORIZED",
              message: "نام کاربری یا رمز عبور درست نیست.",
            });
          await touchLocalUser(record.user.id);
          return { user: await createLocalSession(ctx, record.user) };
        } catch (error) {
          if (error instanceof TRPCError) throw error;
          throw localAuthError(error);
        }
      }),
    requestPasswordReset: publicProcedure
      .input(z.object({ username: z.string().trim().min(3).max(32) }))
      .mutation(async ({ ctx, input }) => {
        try {
          await enforceRateLimit(
            "reset-request",
            ctx.req,
            RATE_LIMIT_RULES.resetRequest
          );
          const username = validateUsername(input.username);
          const record = await getLocalCredentialByUsername(username);
          if (!record)
            return { accepted: true, previewCode: null as string | null };
          const code = createResetCode();
          await createPasswordResetToken(record.user.id, hashResetCode(code));
          return {
            accepted: true,
            previewCode: ENV.isProduction ? null : code,
          };
        } catch (error) {
          throw localAuthError(error);
        }
      }),
    resetPassword: publicProcedure
      .input(
        z.object({
          username: z.string().trim().min(3).max(32),
          code: z.string().regex(/^\d{6}$/),
          password: z.string().min(8).max(128),
        })
      )
      .mutation(async ({ ctx, input }) => {
        try {
          await enforceRateLimit(
            "reset-submit",
            ctx.req,
            RATE_LIMIT_RULES.resetSubmit
          );
          validatePassword(input.password);
          const username = validateUsername(input.username);
          const user = await resetLocalPassword({
            username,
            tokenHash: hashResetCode(input.code),
            passwordHash: await hashPassword(input.password),
          });
          return { user: await createLocalSession(ctx, user) };
        } catch (error) {
          if (error instanceof TRPCError) throw error;
          throw localAuthError(error);
        }
      }),
    logout: publicProcedure.mutation(({ ctx }) => {
      const cookieOptions = getSessionCookieOptions(ctx.req);
      ctx.res.clearCookie(COOKIE_NAME, { ...cookieOptions, maxAge: -1 });
      return { success: true } as const;
    }),
  }),

  sports: router({
    details: publicProcedure
      .input(z.object({ fixtureId: z.string().min(1) }))
      .query(({ input }) =>
        fetchSportsDetails(input.fixtureId, ENV.sportsApiKey)
      ),
    directory: publicProcedure.query(() => SPORTS_DIRECTORY),
    live: publicProcedure.query(() =>
      fetchSportsUniverse(ENV.sportsApiKey, 30, true)
    ),
    fixtures: publicProcedure
      .input(
        z
          .object({ next: z.number().int().min(1).max(30).default(10) })
          .optional()
      )
      .query(({ input }) =>
        fetchSportsUniverse(ENV.sportsApiKey, input?.next ?? 10, false)
      ),
  }),

  bet: router({
    mine: protectedProcedure.query(({ ctx }) => getUserBets(ctx.user.id)),
    place: protectedProcedure
      .input(
        z.object({
          currency: z
            .string()
            .trim()
            .toUpperCase()
            .min(2)
            .max(12)
            .default("USDT"),
          stake: z.number().finite().min(1).max(1_000_000),
          // `odds` is advisory: it lets the server detect a stale screen, but the
          // ticket is priced from the sportsMarkets snapshot inside placeBet.
          selections: z
            .array(
              z.object({
                id: z.string().min(1),
                match: z.string().min(1),
                market: z.string().min(1),
                odds: z.number().finite().positive().max(1_000).optional(),
              })
            )
            .min(1)
            .max(20),
        })
      )
      .mutation(async ({ ctx, input }) => {
        try {
          return await placeBet({
            userId: ctx.user.id,
            currency: input.currency,
            stake: input.stake,
            selections: input.selections,
          });
        } catch (error) {
          throw betError(error);
        }
      }),
  }),

  crash: router({
    current: publicProcedure.query(
      async () => (await getActiveCrashRound()) ?? createCrashRound()
    ),
    history: publicProcedure.query(() => getCrashHistory()),
    place: protectedProcedure
      .input(
        z.object({
          roundId: z.number().int().positive(),
          currency: z
            .string()
            .trim()
            .toUpperCase()
            .min(2)
            .max(12)
            .default("USDT"),
          stake: z.number().finite().min(1).max(1_000_000),
        })
      )
      .mutation(({ ctx, input }) =>
        placeCrashBet(ctx.user.id, input.roundId, input.stake, input.currency)
      ),
    cashout: protectedProcedure
      .input(z.object({ betId: z.number().int().positive() }))
      .mutation(({ ctx, input }) => cashoutCrashBet(ctx.user.id, input.betId)),
  }),

  rewards: router({
    segments: publicProcedure.query(() => ({
      source: "backend" as const,
      segments: getWheelSegments(),
    })),
    status: protectedProcedure.query(({ ctx }) => getWheelStatus(ctx.user.id)),
    history: protectedProcedure.query(({ ctx }) =>
      getWheelHistory(ctx.user.id)
    ),
    activity: protectedProcedure.query(({ ctx }) =>
      getActivityRewardStatus(ctx.user.id)
    ),
    claimActivity: protectedProcedure
      .input(z.object({ activityCode: z.string().trim().min(1).max(48) }))
      .mutation(async ({ ctx, input }) => {
        try {
          return await claimActivityReward(ctx.user.id, input.activityCode);
        } catch (error) {
          if (String(error).includes("ACTIVITY_ALREADY_CLAIMED"))
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "پاداش این فعالیت امروز قبلاً دریافت شده است.",
            });
          if (String(error).includes("UNKNOWN_ACTIVITY"))
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "این فعالیت در حال حاضر فعال نیست.",
            });
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "ثبت پاداش فعالیت ممکن نشد.",
          });
        }
      }),
    spin: protectedProcedure.mutation(async ({ ctx }) => {
      try {
        const status = await getWheelStatus(ctx.user.id);
        if (!status.canSpin)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "امروز قبلاً از گردونه استفاده کرده‌ای.",
          });
        return await spinLuckyWheel(ctx.user.id);
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        if (String(error).includes("wheelSpins_user_day_unique")) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "امروز قبلاً از گردونه استفاده کرده‌ای.",
          });
        }
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "ثبت نتیجهٔ گردونه ممکن نشد.",
        });
      }
    }),
  }),

  promotions: router({
    active: publicProcedure.query(() => getActivePromotions()),
    claim: protectedProcedure
      .input(z.object({ promotionId: z.number().int().positive() }))
      .mutation(({ ctx, input }) =>
        claimPromotion(ctx.user.id, input.promotionId)
      ),
  }),

  tournaments: router({
    active: publicProcedure.query(() => getTournaments()),
    leaderboard: publicProcedure
      .input(z.object({ tournamentId: z.number().int().positive() }))
      .query(({ input }) => getTournamentLeaderboard(input.tournamentId)),
  }),

  vip: router({
    summary: protectedProcedure.query(({ ctx }) => getVipSummary(ctx.user.id)),
  }),

  games: router({
    catalog: publicProcedure
      .input(
        z
          .object({
            vertical: z.string().trim().min(1).max(32).optional(),
            category: z.string().trim().min(1).max(48).optional(),
            provider: z.string().trim().min(1).max(96).optional(),
            mode: z.enum(["demo", "real"]).optional(),
            featured: z.boolean().optional(),
            newest: z.boolean().optional(),
            limit: z.number().int().min(1).max(100).optional(),
          })
          .optional()
      )
      .query(({ input }) => getActiveGameCatalog(input)),
  }),

  assets: router({
    active: publicProcedure.query(() => getActiveAssets()),
  }),

  wallet: router({
    status: publicProcedure.query(({ ctx }) => ({
      authenticated: Boolean(ctx.user),
      currency: "USDT" as const,
      requiresLogin: !ctx.user,
    })),
    providerStatus: publicProcedure.query(() =>
      nowPaymentsReadiness(paymentProviderConfig())
    ),
    me: protectedProcedure
      .input(
        z
          .object({
            currency: z
              .string()
              .trim()
              .toUpperCase()
              .min(2)
              .max(12)
              .default("USDT"),
          })
          .optional()
      )
      .query(async ({ ctx, input }) => {
        const wallet = await getOrCreateWalletByUserId(
          ctx.user.id,
          input?.currency ?? "USDT"
        );
        return wallet
          ? {
              currency: wallet.currency,
              availableBalance: Number(wallet.availableBalance),
              lockedBalance: Number(wallet.lockedBalance),
            }
          : null;
      }),
    portfolio: protectedProcedure.query(({ ctx }) =>
      getWalletPortfolio(ctx.user.id)
    ),
    transactions: protectedProcedure.query(({ ctx }) =>
      getWalletTransactions(ctx.user.id)
    ),
    request: protectedProcedure
      .input(
        z.object({
          type: z.enum(["deposit", "withdrawal"]),
          currency: z
            .string()
            .trim()
            .toUpperCase()
            .min(2)
            .max(12)
            .default("USDT"),
          amount: z.number().finite().positive().max(1_000_000),
          network: z.string().max(24).optional(),
          address: z.string().max(160).optional(),
        })
      )
      .mutation(({ ctx, input }) =>
        executeWalletProviderRequest({ ...input, userId: ctx.user.id })
      ),
  }),

  notifications: router({
    list: protectedProcedure.query(({ ctx }) => getNotifications(ctx.user.id)),
    unreadCount: protectedProcedure.query(({ ctx }) =>
      getUnreadNotificationCount(ctx.user.id)
    ),
    markRead: protectedProcedure
      .input(z.object({ notificationId: z.number().int().positive() }))
      .mutation(({ ctx, input }) =>
        markNotificationRead(ctx.user.id, input.notificationId)
      ),
    markAllRead: protectedProcedure.mutation(({ ctx }) =>
      markAllNotificationsRead(ctx.user.id)
    ),
  }),

  watchlist: router({
    list: protectedProcedure.query(({ ctx }) => getSportWatchlist(ctx.user.id)),
    add: protectedProcedure
      .input(
        z.object({
          eventId: z.string().trim().min(1).max(96),
          sport: z.string().trim().min(1).max(48),
          league: z.string().trim().min(1).max(160),
          home: z.string().trim().min(1).max(160),
          away: z.string().trim().min(1).max(160),
          eventTime: z.date().nullable().optional(),
        })
      )
      .mutation(({ ctx, input }) => addSportWatchlist(ctx.user.id, input)),
    remove: protectedProcedure
      .input(z.object({ watchlistId: z.number().int().positive() }))
      .mutation(({ ctx, input }) =>
        removeSportWatchlist(ctx.user.id, input.watchlistId)
      ),
    alerts: protectedProcedure.query(({ ctx }) =>
      getSportAlertPreferences(ctx.user.id)
    ),
    setAlert: protectedProcedure
      .input(
        z.object({
          watchlistId: z.number().int().positive(),
          alertType: z.enum(["kickoff", "odds_change", "result"]),
          threshold: z.number().positive().max(100).nullable().optional(),
          enabled: z.boolean(),
        })
      )
      .mutation(({ ctx, input }) =>
        upsertSportAlertPreference(ctx.user.id, input)
      ),
  }),

  admin: router({
    overview: adminProcedure.query(() => getAdminOverview()),
    notify: adminProcedure
      .input(
        z.object({
          target: z.enum(["user", "all"]),
          userId: z.number().int().positive().optional(),
          type: z.enum(["system", "bet", "wallet", "reward", "sports"]),
          title: z.string().trim().min(1).max(160),
          message: z.string().trim().min(1).max(4_000),
          href: z.string().trim().max(320).optional(),
        })
      )
      .mutation(({ input }) => createAdminNotification(input)),
    assetUpsert: adminProcedure
      .input(
        z.object({
          code: z.string().trim().toUpperCase().min(2).max(12),
          name: z.string().trim().min(2).max(64),
          symbol: z.string().trim().toUpperCase().min(2).max(12),
          decimals: z.number().int().min(0).max(18),
          status: z.enum(["active", "maintenance", "disabled"]),
          networks: z.array(z.string().trim().min(1).max(24)).min(1).max(8),
          isBase: z.boolean().optional(),
        })
      )
      .mutation(({ input }) => upsertAdminAsset(input)),
    assetStatus: adminProcedure
      .input(
        z.object({
          assetId: z.number().int().positive(),
          status: z.enum(["active", "maintenance", "disabled"]),
        })
      )
      .mutation(({ input }) =>
        updateAdminAssetStatus(input.assetId, input.status)
      ),
    gameStatus: adminProcedure
      .input(
        z.object({
          gameId: z.number().int().positive(),
          status: z.enum(["active", "maintenance", "disabled"]),
        })
      )
      .mutation(({ input }) =>
        updateAdminGameStatus(input.gameId, input.status)
      ),
    promotionStatus: adminProcedure
      .input(
        z.object({
          promotionId: z.number().int().positive(),
          status: z.enum(["draft", "active", "expired"]),
        })
      )
      .mutation(({ input }) =>
        updateAdminPromotionStatus(input.promotionId, input.status)
      ),
    reviewTransaction: adminProcedure
      .input(
        z.object({
          transactionId: z.number().int().positive(),
          status: z.enum(["confirmed", "failed", "cancelled"]),
        })
      )
      .mutation(({ input }) => reviewAdminWalletTransaction(input)),
  }),

  account: router({
    overview: protectedProcedure.query(async ({ ctx }) => ({
      bets: await getUserBets(ctx.user.id),
      wheelSpins: await getWheelHistory(ctx.user.id),
      walletTransactions: await getWalletTransactions(ctx.user.id),
    })),
  }),

  support: router({
    chat: publicProcedure
      .input(
        z.object({
          messages: z
            .array(
              z.object({
                role: z.enum(["user", "assistant"]),
                content: z.string().trim().min(1).max(2_000),
              })
            )
            .min(1)
            .max(12),
        })
      )
      .mutation(async ({ ctx, input }) => {
        // Paid inference endpoint: quota is enforced before the model is called,
        // outside the try so the limit error is not swallowed into a fallback reply.
        const quotaScope = ctx.user ? "support-user" : "support-guest";
        const quotaRule = ctx.user
          ? RATE_LIMIT_RULES.supportChatUser
          : RATE_LIMIT_RULES.supportChatGuest;
        await enforceRateLimit(
          quotaScope,
          ctx.req,
          quotaRule,
          ctx.user ? String(ctx.user.id) : undefined
        );
        try {
          const accountContext = ctx.user
            ? await getSupportAccountContext(ctx.user.id)
            : null;
          const riskProfile = ctx.user
            ? await getUserRiskProfile(ctx.user.id)
            : null;
          const accountPrompt = accountContext
            ? `\n\nاطلاعات read-only حساب کاربر جاری که فقط برای پاسخ به سؤال‌های حسابی معتبر است:\n${JSON.stringify({ ...accountContext, riskProfile: riskProfile?.profile ?? "balanced" })}\nاین اطلاعات snapshot فعلی backend است؛ آن را به کاربر نسبت بده و اگر سؤال دربارهٔ تغییر یا عملیات بود، بگو از داخل چت امکان تغییر وجود ندارد. پروفایل ریسک فقط برای توضیح سقف‌های محتاطانه است و هرگز مجوز توصیهٔ شخصی یا تضمین نتیجه نیست.`
            : ctx.user
              ? "\n\nکاربر وارد حساب است، اما snapshot حساب فعلاً از backend در دسترس نیست؛ دربارهٔ موجودی یا betهای شخصی حدس نزن و بگو صفحهٔ حساب را دوباره بررسی کند."
              : "\n\nکاربر مهمان است و هیچ اطلاعات حسابی در اختیار نداری؛ دربارهٔ موجودی یا betهای شخصی حدس نزن و او را به ورود به حساب راهنمایی کن.";
          const response = await invokeLLM({
            model: "gpt-5-mini",
            maxCompletionTokens: 500,
            messages: [
              {
                role: "system",
                content:
                  "تو پشتیبان فارسی Nexus Bet هستی و پاسخ‌گویی واقعی انجام می‌دهی. به هر سؤال کاربر تا حد ممکن مستقیم، طبیعی و کاربردی پاسخ بده و اگر سؤال خارج از پلتفرم بود، صادقانه بگو چه کمکی از دستت برمی‌آید. پاسخ را به فارسی و با لحن گرم بنویس و از markdown ساده استفاده کن. دربارهٔ مسیرهای پلتفرم مانند مسابقات، کیف پول، بلیت، بازی انفجار، پاداش، اعلان‌ها، تاریخچهٔ شرط‌ها و حساب توضیح بده. هیچ سود یا نتیجه‌ای را تضمین نکن، توصیهٔ شرط‌بندی شخصی نده و ادعا نکن تراکنش یا حساب کاربر را دیده یا تغییر داده‌ای." +
                  accountPrompt,
              },
              ...input.messages.map(m => ({
                role: m.role as "user" | "assistant",
                content: m.content,
              })),
            ],
          });
          const content = response.choices[0]?.message?.content;
          const EMPTY_LLM_CONTENT =
            "پاسخ هوشمند در این لحظه از سرویس AI دریافت نشد";
          return {
            reply:
              typeof content === "string" && content.trim()
                ? content
                : EMPTY_LLM_CONTENT,
          };
        } catch (error) {
          console.warn("[support.chat]", error);
          return {
            reply:
              "پشتیبانی هوشمند موقتاً در دسترس نیست. از صفحهٔ حساب یا اعلان‌ها هم می‌توانی کمک بگیری.",
          };
        }
      }),
  }),

  ai: router({
    riskProfile: router({
      get: protectedProcedure.query(({ ctx }) =>
        getUserRiskProfile(ctx.user.id)
      ),
      set: protectedProcedure
        .input(z.object({ profile: z.enum(riskProfileValues) }))
        .mutation(({ ctx, input }) =>
          setUserRiskProfile(ctx.user.id, input.profile)
        ),
    }),
    stakeAssistant: protectedProcedure
      .input(
        z.object({
          currency: z
            .string()
            .trim()
            .toUpperCase()
            .min(2)
            .max(12)
            .default("USDT"),
          combinedOdds: z.number().finite().positive().max(1_000),
          profile: z.enum(riskProfileValues).optional(),
        })
      )
      .query(async ({ ctx, input }) => {
        const wallet = await getOrCreateWalletByUserId(
          ctx.user.id,
          input.currency
        );
        const savedProfile = await getUserRiskProfile(ctx.user.id);
        return calculateStakeSuggestion({
          availableBalance: Number(wallet?.availableBalance ?? 0),
          lockedBalance: Number(wallet?.lockedBalance ?? 0),
          combinedOdds: input.combinedOdds,
          profile: normalizeRiskProfile(input.profile ?? savedProfile.profile),
        });
      }),
    matchInsight: publicProcedure
      .input(
        z.object({
          match: z.object({
            id: z.string(),
            sport: z.string(),
            league: z.string(),
            home: z.string(),
            away: z.string(),
            status: z.string(),
            score: z.string().optional(),
            markets: z
              .array(
                z.object({
                  name: z.string(),
                  label: z.string(),
                  odds: z.number().positive(),
                })
              )
              .max(12),
          }),
        })
      )
      .query(async ({ input }) => {
        try {
          const response = await invokeLLM({
            model: "gpt-5-mini",
            messages: [
              {
                role: "system",
                content:
                  "تو تحلیل‌گر Nexus Bet هستی. فقط insight داده‌محور و غیرقطعی بده؛ نتیجه یا سود را تضمین نکن، توصیهٔ شخصی برای شرط نده و اگر داده کافی نیست صادقانه بگو. پاسخ فارسی و کوتاه باشد.",
              },
              {
                role: "user",
                content: `برای این مسابقه حداکثر سه نکتهٔ قابل‌فهم دربارهٔ وضعیت، بازارهای موجود و ریسک بنویس. فقط JSON مطابق schema برگردان. دادهٔ backend:\n${JSON.stringify(input.match)}`,
              },
            ],
            response_format: {
              type: "json_schema",
              json_schema: {
                name: "nexus_match_insight",
                strict: true,
                schema: {
                  type: "object",
                  properties: {
                    summary: { type: "string" },
                    signals: {
                      type: "array",
                      maxItems: 3,
                      items: {
                        type: "object",
                        properties: {
                          label: { type: "string" },
                          detail: { type: "string" },
                          risk: {
                            type: "string",
                            enum: ["کم", "متوسط", "بالا"],
                          },
                        },
                        required: ["label", "detail", "risk"],
                        additionalProperties: false,
                      },
                    },
                  },
                  required: ["summary", "signals"],
                  additionalProperties: false,
                },
              },
            },
          });
          const raw = response.choices[0]?.message?.content;
          const parsed = JSON.parse(typeof raw === "string" ? raw : "{}");
          return {
            summary:
              typeof parsed.summary === "string"
                ? parsed.summary
                : "برای این مسابقه insight قابل اتکایی تولید نشد.",
            signals: Array.isArray(parsed.signals)
              ? parsed.signals.slice(0, 3)
              : [],
            source: "ai" as const,
          };
        } catch (error) {
          console.warn("[Nexus AI] Match insight unavailable:", error);
          return {
            summary:
              "تحلیل هوشمند فعلاً در دسترس نیست؛ دادهٔ مسابقه و بازارها را مستقل بررسی کن.",
            signals: [],
            source: "empty" as const,
          };
        }
      }),
    smartPicks: publicProcedure
      .input(
        z.object({
          candidates: z
            .array(
              z.object({
                eventId: z.string().min(1),
                league: z.string(),
                match: z.string(),
                sport: z.string(),
                marketLabel: z.string(),
                marketName: z.string(),
                odds: z.number().finite().positive(),
                status: z.string(),
                popularity: z.number().finite().min(0).max(100),
              })
            )
            .max(40),
        })
      )
      .query(({ input }) => rankSmartPicks(input.candidates)),
  }),
});

export type AppRouter = typeof appRouter;
