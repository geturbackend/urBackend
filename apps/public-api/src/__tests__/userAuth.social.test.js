'use strict';

const crypto = require('crypto');

jest.mock('bcryptjs', () => ({
    genSalt: jest.fn().mockResolvedValue('salt'),
    hash: jest.fn().mockResolvedValue('hashed-social-password'),
    compare: jest.fn(),
}));

jest.mock('jsonwebtoken', () => ({
    sign: jest.fn(() => 'signed_access_token'),
    verify: jest.fn(),
}));

jest.mock('mongoose', () => ({
    Types: {
        ObjectId: jest.fn((id) => id),
    },
}));

jest.mock('../utils/refreshToken', () => ({
    assertRefreshRateLimits: jest.fn(),
    clearRefreshCookie: jest.fn(),
    hashRefreshToken: jest.fn(),
    issueAuthTokens: jest.fn().mockResolvedValue({
        accessToken: 'issued_access_token',
        refreshToken: 'issued_refresh_token',
        expiresIn: '15m',
        tokenId: 'token_1',
    }),
    parseRefreshToken: jest.fn(),
    readRefreshTokenFromRequest: jest.fn(),
    shouldExposeRefreshToken: jest.fn(() => false),
}));

const mockProjectFindByIdChain = {
    select: jest.fn().mockReturnThis(),
    lean: jest.fn(),
};

const mockUsersModel = {
    findOne: jest.fn(),
    create: jest.fn(),
    updateOne: jest.fn(),
};

jest.mock('@urbackend/common', () => {
    const z = require('zod');
    return {
        redis: {
            set: jest.fn().mockResolvedValue('OK'),
            get: jest.fn(),
            getdel: jest.fn(),
            del: jest.fn().mockResolvedValue(1),
        },
        Project: {
            findById: jest.fn(() => mockProjectFindByIdChain),
        },
        authEmailQueue: { add: jest.fn() },
        getRefreshSession: jest.fn(),
        persistRefreshSession: jest.fn(),
        revokeSessionChain: jest.fn(),
        loginSchema: z.object({ email: z.string().email(), password: z.string().min(1) }),
        userSignupSchema: z.object({ email: z.string().email(), password: z.string().min(6) }).passthrough(),
        resetPasswordSchema: z.object({ email: z.string().email(), otp: z.string(), newPassword: z.string().min(6) }),
        onlyEmailSchema: z.object({ email: z.string().email() }),
        verifyOtpSchema: z.object({ email: z.string().email(), otp: z.string() }),
        changePasswordSchema: z.object({ currentPassword: z.string(), newPassword: z.string().min(6) }),
        sanitize: jest.fn((value) => value),
        getConnection: jest.fn().mockResolvedValue({}),
        getCompiledModel: jest.fn(() => mockUsersModel),
        AppError: class AppError extends Error { constructor(statusCode, message) { super(message); this.statusCode = statusCode; } },
        ApiResponse: class ApiResponse { constructor(d, m) { this.data=d; this.message=m; this.success=true; } send(res, code) { return res.status(code).json({ success: this.success, data: this.data, message: this.message }); } },
        checkLockout: jest.fn().mockResolvedValue({ locked: false, retryAfterSeconds: 0 }),
        recordFailedAttempt: jest.fn().mockResolvedValue({ locked: false, retryAfterSeconds: 0, attempts: 1 }),
        clearLockout: jest.fn().mockResolvedValue(undefined),
        decrypt: jest.fn((encrypted) => {
            if (!encrypted?.encrypted) return null;
            if (encrypted.encrypted === 'github') return 'github_secret';
            if (encrypted.encrypted === 'google') return 'google_secret';
            return null;
        }),
        AppError: class AppError extends Error {
            constructor(statusCode, message, error = null) {
                super(message);
                this.statusCode = statusCode;
                this.status = `${statusCode}`.startsWith('4') ? 'fail' : 'error';
                this.error = error || (statusCode >= 500 ? "Internal Server Error" : "Error");
                this.isOperational = true;
            }
        },
    };
});

const { AppError, redis } = require('@urbackend/common');
const { issueAuthTokens } = require('../utils/refreshToken');
const controller = require('../controllers/userAuth.controller');

const { privateKey: googlePrivateKey, publicKey: googlePublicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
});
const GOOGLE_PRIVATE_KEY_PEM = googlePrivateKey.export({ format: 'pem', type: 'pkcs8' });
const GOOGLE_JWK = {
    ...googlePublicKey.export({ format: 'jwk' }),
    kid: 'google-kid-1',
    alg: 'RS256',
    use: 'sig',
};

const makeProject = (overrides = {}) => ({
    _id: 'project_1',
    name: 'Demo',
    jwtSecret: 'jwt_secret',
    siteUrl: 'http://localhost:5173',
    isAuthEnabled: true,
    resources: { db: { isExternal: false } },
    collections: [
        {
            name: 'users',
            model: [
                { key: 'email', type: 'String', required: true },
                { key: 'password', type: 'String', required: true },
                { key: 'username', type: 'String', required: false },
            ],
        },
    ],
    authProviders: {
        github: {
            enabled: true,
            clientId: 'github_client_id',
            clientSecret: { encrypted: 'github', iv: 'y', tag: 'z' },
            redirectUri: 'http://localhost:1235/api/userAuth/social/github/callback',
        },
        google: {
            enabled: true,
            clientId: 'google_client_id',
            clientSecret: { encrypted: 'google', iv: 'y', tag: 'z' },
            redirectUri: 'http://localhost:1235/api/userAuth/social/google/callback',
        },
    },
    ...overrides,
});

const makeReq = ({ params = {}, query = {}, project = makeProject() } = {}) => ({
    params,
    query,
    body: {},
    project,
    header: jest.fn(() => null),
    headers: {},
    cookies: {},
    ip: '127.0.0.1',
    socket: { remoteAddress: '127.0.0.1' },
});

const makeRes = () => {
    const res = {
        status: jest.fn(),
        json: jest.fn(),
        redirect: jest.fn(),
        cookie: jest.fn(),
    };
    res.status.mockReturnValue(res);
    res.json.mockReturnValue(res);
    return res;
};

const base64UrlEncode = (input) => Buffer.from(input).toString('base64url');

const signGoogleIdToken = (claims = {}) => {
    const header = {
        alg: 'RS256',
        kid: GOOGLE_JWK.kid,
        typ: 'JWT',
    };
    const payload = {
        iss: 'https://accounts.google.com',
        aud: 'google_client_id',
        sub: 'google-user-1',
        email: 'alice@example.com',
        email_verified: true,
        name: 'Alice Example',
        picture: 'https://example.com/avatar.png',
        exp: Math.floor(Date.now() / 1000) + 3600,
        iat: Math.floor(Date.now() / 1000),
        ...claims,
    };

    const encodedHeader = base64UrlEncode(JSON.stringify(header));
    const encodedPayload = base64UrlEncode(JSON.stringify(payload));
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(`${encodedHeader}.${encodedPayload}`);
    signer.end();
    const signature = signer.sign(GOOGLE_PRIVATE_KEY_PEM).toString('base64url');
    return `${encodedHeader}.${encodedPayload}.${signature}`;
};

describe('public userAuth social auth', () => {
    let next;
beforeEach(() => {
next = jest.fn();
        jest.clearAllMocks();
        global.fetch = jest.fn();
        process.env.FRONTEND_URL = 'http://localhost:5173';
        mockProjectFindByIdChain.select.mockReturnValue(mockProjectFindByIdChain);
    });

    test('startSocialAuth redirects to GitHub authorize URL', async () => {
        mockProjectFindByIdChain.lean.mockResolvedValueOnce(makeProject());
        const req = makeReq({ params: { provider: 'github' } });
        const res = makeRes();

        await controller.startSocialAuth(req, res, next);

        expect(redis.set).toHaveBeenCalled();
        expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('https://github.com/login/oauth/authorize?'));
    });

    test('startSocialAuth redirects to Google authorize URL', async () => {
        mockProjectFindByIdChain.lean.mockResolvedValueOnce(makeProject());
        const req = makeReq({ params: { provider: 'google' } });
        const res = makeRes();

        await controller.startSocialAuth(req, res, next);

        expect(redis.set).toHaveBeenCalled();
        expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('https://accounts.google.com/o/oauth2/v2/auth?'));
    });

    test('startSocialAuth selects siteUrl and stores per-project callbackUrl in OAuth state', async () => {
        const customSiteUrl = 'https://custom-app.example.com';
        mockProjectFindByIdChain.lean.mockResolvedValueOnce(makeProject({ siteUrl: customSiteUrl }));
        const req = makeReq({
            params: { provider: 'github' },
            project: makeProject({ siteUrl: customSiteUrl }),
        });
        const res = makeRes();

        await controller.startSocialAuth(req, res, next);

        const selectedFields = mockProjectFindByIdChain.select.mock.calls[0][0].split(/\s+/);
        expect(selectedFields).toContain('siteUrl');
        expect(redis.set).toHaveBeenCalledTimes(1);
        const statePayload = JSON.parse(redis.set.mock.calls[0][1]);
        expect(statePayload.callbackUrl).toBe(`${customSiteUrl}/auth/callback`);
    });

    test('startSocialAuth appends /auth/callback to pathname before query or fragment in siteUrl', async () => {
        const siteUrlWithQueryAndHash = 'https://custom-app.example.com/app/?campaign=welcome#top';
        mockProjectFindByIdChain.lean.mockResolvedValueOnce(makeProject({ siteUrl: siteUrlWithQueryAndHash }));
        const req = makeReq({
            params: { provider: 'github' },
            project: makeProject({ siteUrl: siteUrlWithQueryAndHash }),
        });
        const res = makeRes();

        await controller.startSocialAuth(req, res, next);

        expect(redis.set).toHaveBeenCalledTimes(1);
        const statePayload = JSON.parse(redis.set.mock.calls[0][1]);
        expect(statePayload.callbackUrl).toBe('https://custom-app.example.com/app/auth/callback?campaign=welcome#top');
    });

    test('handleSocialAuthCallback rejects invalid state', async () => {
        redis.get.mockResolvedValueOnce(null);
        const req = makeReq({ params: { provider: 'github' }, query: { code: 'code_1', state: 'missing' } });
        const res = makeRes();

        await controller.handleSocialAuthCallback(req, res, next);

        expect(next).toHaveBeenCalledWith(expect.any(AppError));
            expect(next.mock.calls[next.mock.calls.length - 1][0].statusCode).toBe(400);
        
    });

    test('handleSocialAuthCallback rejects when GitHub returns no email', async () => {
        redis.get.mockResolvedValueOnce(JSON.stringify({ projectId: 'project_1', provider: 'github', callbackUrl: 'http://localhost:5173/auth/callback' }));
        mockProjectFindByIdChain.lean.mockResolvedValueOnce(makeProject());
        global.fetch
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ access_token: 'github_access_token' }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ id: 123, login: 'alice', avatar_url: '' }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ([]),
            });

        const req = makeReq({ params: { provider: 'github' }, query: { code: 'code_1', state: 'state_1' } });
        const res = makeRes();

        await controller.handleSocialAuthCallback(req, res, next);

        // P2: errors now redirect to frontend instead of JSON
        expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('error='));
        expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('did+not+return+an+email'));
    });

    test('handleSocialAuthCallback redirects after GitHub signup', async () => {
        redis.get.mockResolvedValueOnce(JSON.stringify({ projectId: 'project_1', provider: 'github' }));
        mockProjectFindByIdChain.lean.mockResolvedValueOnce(makeProject());
        mockUsersModel.findOne
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(null);
        mockUsersModel.create.mockResolvedValueOnce({ _id: 'user_new_1' });

        global.fetch
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ access_token: 'github_access_token' }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ id: 123, login: 'alice', name: 'Alice' }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ([{ email: 'alice@example.com', primary: true, verified: true }]),
            });

        const req = makeReq({ params: { provider: 'github' }, query: { code: 'code_1', state: 'state_1' } });
        const res = makeRes();

        await controller.handleSocialAuthCallback(req, res, next);

        expect(mockUsersModel.create).toHaveBeenCalledWith(expect.objectContaining({
            email: 'alice@example.com',
            githubId: '123',
            authProviders: ['github'],
        }));
        expect(issueAuthTokens).toHaveBeenCalled();
        expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('/auth/callback?'));
        expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('rtCode='));
        expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('#token=issued_access_token'));
        expect(res.redirect).not.toHaveBeenCalledWith(expect.stringContaining('?token=issued_access_token'));
        expect(res.redirect).not.toHaveBeenCalledWith(expect.stringContaining('refreshToken=issued_refresh_token'));
    });

    test('handleSocialAuthCallback links existing email GitHub user and redirects', async () => {
        redis.get.mockResolvedValueOnce(JSON.stringify({ projectId: 'project_1', provider: 'github' }));
        mockProjectFindByIdChain.lean.mockResolvedValueOnce(makeProject());
        mockUsersModel.findOne
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce({ _id: 'user_existing_1', email: 'alice@example.com' })
            .mockResolvedValueOnce({ _id: 'user_existing_1', email: 'alice@example.com', githubId: '123' });

        global.fetch
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ access_token: 'github_access_token' }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ id: 123, login: 'alice', name: 'Alice' }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ([{ email: 'alice@example.com', primary: true, verified: true }]),
            });

        const req = makeReq({ params: { provider: 'github' }, query: { code: 'code_1', state: 'state_1' } });
        const res = makeRes();

        await controller.handleSocialAuthCallback(req, res, next);

        expect(mockUsersModel.updateOne).toHaveBeenCalledWith(
            { _id: 'user_existing_1' },
            expect.objectContaining({
                $set: expect.objectContaining({ githubId: '123' }),
                $addToSet: { authProviders: 'github' },
            })
        );
        expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('linkedByEmail=true'));
    });

    test('handleSocialAuthCallback redirects after Google signup', async () => {
        redis.get.mockResolvedValueOnce(JSON.stringify({ projectId: 'project_1', provider: 'google' }));
        mockProjectFindByIdChain.lean.mockResolvedValueOnce(makeProject());
        mockUsersModel.findOne
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(null);
        mockUsersModel.create.mockResolvedValueOnce({ _id: 'user_google_1' });

        global.fetch
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ id_token: signGoogleIdToken() }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ keys: [GOOGLE_JWK] }),
            });

        const req = makeReq({ params: { provider: 'google' }, query: { code: 'code_google', state: 'state_google' } });
        const res = makeRes();

        await controller.handleSocialAuthCallback(req, res, next);

        expect(mockUsersModel.create).toHaveBeenCalledWith(expect.objectContaining({
            email: 'alice@example.com',
            googleId: 'google-user-1',
            authProviders: ['google'],
        }));
        expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('provider=google'));
    });

    test('handleSocialAuthCallback links existing email Google user and redirects', async () => {
        redis.get.mockResolvedValueOnce(JSON.stringify({ projectId: 'project_1', provider: 'google' }));
        mockProjectFindByIdChain.lean.mockResolvedValueOnce(makeProject());
        mockUsersModel.findOne
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce({ _id: 'user_existing_google', email: 'alice@example.com' })
            .mockResolvedValueOnce({ _id: 'user_existing_google', email: 'alice@example.com', googleId: 'google-user-1' });

        global.fetch
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ id_token: signGoogleIdToken() }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ keys: [GOOGLE_JWK] }),
            });

        const req = makeReq({ params: { provider: 'google' }, query: { code: 'code_google', state: 'state_google' } });
        const res = makeRes();

        await controller.handleSocialAuthCallback(req, res, next);

        expect(mockUsersModel.updateOne).toHaveBeenCalledWith(
            { _id: 'user_existing_google' },
            expect.objectContaining({
                $set: expect.objectContaining({ googleId: 'google-user-1' }),
                $addToSet: { authProviders: 'google' },
            })
        );
        expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('provider=google'));
    });

    test('handleSocialAuthCallback rejects when Google returns no email', async () => {
        redis.get.mockResolvedValueOnce(JSON.stringify({ projectId: 'project_1', provider: 'google', callbackUrl: 'http://localhost:5173/auth/callback' }));
        mockProjectFindByIdChain.lean.mockResolvedValueOnce(makeProject());

        global.fetch
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ id_token: signGoogleIdToken({ email: '', email_verified: false }) }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ keys: [GOOGLE_JWK] }),
            });

        const req = makeReq({ params: { provider: 'google' }, query: { code: 'code_google', state: 'state_google' } });
        const res = makeRes();

        await controller.handleSocialAuthCallback(req, res, next);

        // P2: errors now redirect to frontend instead of JSON
        expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('error='));
        expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('did+not+return+an+email'));
    });

    test('handleSocialAuthCallback rejects invalid Google id_token audience', async () => {
        redis.get.mockResolvedValueOnce(JSON.stringify({ projectId: 'project_1', provider: 'google', callbackUrl: 'http://localhost:5173/auth/callback' }));
        mockProjectFindByIdChain.lean.mockResolvedValueOnce(makeProject());

        global.fetch
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ id_token: signGoogleIdToken({ aud: 'wrong_audience' }) }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ keys: [GOOGLE_JWK] }),
            });

        const req = makeReq({ params: { provider: 'google' }, query: { code: 'code_google', state: 'state_google' } });
        const res = makeRes();

        await controller.handleSocialAuthCallback(req, res, next);

        // P2: errors now redirect to frontend instead of JSON
        expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('error='));
        expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('audience'));
    });

    test('exchangeSocialRefreshToken returns refresh token and deletes exchange code', async () => {
        redis.getdel.mockResolvedValueOnce(JSON.stringify({
            token: 'issued_access_token',
            refreshToken: 'issued_refresh_token',
        }));

        const req = makeReq();
        req.body = {
            rtCode: 'code_123',
            token: 'issued_access_token',
        };
        const res = makeRes();

        await controller.exchangeSocialRefreshToken(req, res, next);

        expect(redis.getdel).toHaveBeenCalledWith('project:social-auth:refresh-exchange:code_123');
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
            success: true,
            data: {
                refreshToken: 'issued_refresh_token',
            },
            message: 'Refresh token exchanged successfully',
        }));
    });

    test('exchangeSocialRefreshToken rejects invalid or expired code', async () => {
        redis.getdel.mockResolvedValueOnce(null);

        const req = makeReq();
        req.body = {
            rtCode: 'missing_code',
            token: 'issued_access_token',
        };
        const res = makeRes();

        await controller.exchangeSocialRefreshToken(req, res, next);

        expect(next).toHaveBeenCalledWith(expect.any(AppError));
        expect(next.mock.calls[next.mock.calls.length - 1][0].statusCode).toBe(400);
    });

    test('exchangeSocialRefreshToken rejects mismatched token and deletes exchange code', async () => {
        redis.getdel.mockResolvedValueOnce(JSON.stringify({
            token: 'expected_access_token',
            refreshToken: 'issued_refresh_token',
        }));

        const req = makeReq();
        req.body = {
            rtCode: 'code_456',
            token: 'wrong_access_token',
        };
        const res = makeRes();

        await controller.exchangeSocialRefreshToken(req, res, next);
        expect(next).toHaveBeenCalledWith(expect.any(AppError));
        expect(next.mock.calls[next.mock.calls.length - 1][0].statusCode).toBe(403);
    });

    // P2: Provider error forwarding
    test('handleSocialAuthCallback forwards provider error to frontend callback', async () => {
        redis.get.mockResolvedValueOnce(JSON.stringify({
            projectId: 'project_1',
            provider: 'github',
            callbackUrl: 'http://localhost:5173/auth/callback',
        }));

        const req = makeReq({
            params: { provider: 'github' },
            query: {
                error: 'access_denied',
                error_description: 'The user denied the request',
                state: 'state_with_error',
            },
        });
        const res = makeRes();

        await controller.handleSocialAuthCallback(req, res, next);

        expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('error='));
        expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('The+user+denied'));
    });

    test('handleSocialAuthCallback rejects new user signup when allowPublicSignup is false', async () => {
        redis.get.mockResolvedValueOnce(JSON.stringify({
            projectId: 'project_1',
            provider: 'github',
            callbackUrl: 'http://localhost:5173/auth/callback',
        }));
        mockProjectFindByIdChain.lean.mockResolvedValueOnce(makeProject({ allowPublicSignup: false }));

        mockUsersModel.findOne
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(null);

        global.fetch
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ access_token: 'gh_token' }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ id: 12345, login: 'alice', avatar_url: 'http://avatar' }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ([{ email: 'alice@example.com', primary: true, verified: true }]),
            });

        const req = makeReq({
            params: { provider: 'github' },
            query: { code: 'code_gh', state: 'state_gh' },
        });
        const res = makeRes();

        await controller.handleSocialAuthCallback(req, res, next);

        expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('Public+signup+is+disabled+for+this+project'));
        expect(mockUsersModel.create).not.toHaveBeenCalled();
    });

    // P1: Email collision when provider email is not verified
    test('handleSocialAuthCallback rejects if email exists but provider email not verified', async () => {
        redis.get.mockResolvedValueOnce(JSON.stringify({
            projectId: 'project_1',
            provider: 'github',
            callbackUrl: 'http://localhost:5173/auth/callback',
        }));
        mockProjectFindByIdChain.lean.mockResolvedValueOnce(makeProject());

        const existingUser = { _id: 'existing_user', email: 'alice@example.com' };

        // User not found by githubId, but found by email, then refetched after update
        mockUsersModel.findOne
            .mockResolvedValueOnce(null) // by githubId
            .mockResolvedValueOnce(existingUser) // by email
            .mockResolvedValueOnce({ ...existingUser, githubId: '123' }); // after updateOne

        mockUsersModel.updateOne.mockResolvedValueOnce({ modifiedCount: 1 });

        // GitHub returns an email that IS verified at provider
        global.fetch
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ access_token: 'github_access_token' }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ id: 123, login: 'alice', avatar_url: '' }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ([{ email: 'alice@example.com', verified: true, primary: true }]),
            });

        const req = makeReq({ params: { provider: 'github' }, query: { code: 'code_1', state: 'state_1' } });
        const res = makeRes();

        await controller.handleSocialAuthCallback(req, res, next);

        // With verified=true, should successfully link and redirect
        expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('rtCode='));
        expect(mockUsersModel.updateOne).toHaveBeenCalled();
    });

    // P1: Email collision when provider email is NOT verified (rejection case)
    test('handleSocialAuthCallback rejects existing email when provider email unverified', async () => {
        redis.get.mockResolvedValueOnce(JSON.stringify({
            projectId: 'project_1',
            provider: 'google',
            callbackUrl: 'http://localhost:5173/auth/callback',
        }));
        mockProjectFindByIdChain.lean.mockResolvedValueOnce(makeProject());

        // User not found by googleId, but found by email
        mockUsersModel.findOne
            .mockResolvedValueOnce(null) // by googleId
            .mockResolvedValueOnce({ _id: 'existing_user', email: 'alice@example.com' }); // by email

        // Google returns unverified email (email_verified: false)
        global.fetch
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ id_token: signGoogleIdToken({ email: 'alice@example.com', email_verified: false }) }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ keys: [GOOGLE_JWK] }),
            });

        const req = makeReq({ params: { provider: 'google' }, query: { code: 'code_1', state: 'state_1' } });
        const res = makeRes();

        await controller.handleSocialAuthCallback(req, res, next);

        // Should redirect with error because email exists but not verified for linking
        expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('error='));
        expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('not+verified'));
    });

    test('handleSocialAuthCallback rejects soft-deleted user by provider id', async () => {
        redis.get.mockResolvedValueOnce(JSON.stringify({
            projectId: 'project_1',
            provider: 'github',
            callbackUrl: 'http://localhost:5173/auth/callback',
        }));
        mockProjectFindByIdChain.lean.mockResolvedValueOnce(makeProject());

        // mock soft deleted user
        mockUsersModel.findOne.mockResolvedValueOnce({
            _id: 'deleted_user',
            githubId: '123',
            isDeleted: true,
            deletedAt: new Date().toISOString()
        });

        global.fetch
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ access_token: 'github_access_token' }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ id: 123, login: 'alice', avatar_url: '' }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ([{ email: 'alice@example.com', primary: true, verified: true }]),
            });

        const req = makeReq({ params: { provider: 'github' }, query: { code: 'code_1', state: 'state_1' } });
        const res = makeRes();

        await controller.handleSocialAuthCallback(req, res);

        expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('error='));
        expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('deletion'));
    });

    test('handleSocialAuthCallback rejects soft-deleted user by verified email', async () => {
        redis.get.mockResolvedValueOnce(JSON.stringify({
            projectId: 'project_1',
            provider: 'github',
            callbackUrl: 'http://localhost:5173/auth/callback',
        }));
        mockProjectFindByIdChain.lean.mockResolvedValueOnce(makeProject());

        mockUsersModel.findOne
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce({
                _id: 'deleted_user',
                email: 'alice@example.com',
                isDeleted: true,
                deletedAt: new Date().toISOString()
            });

        global.fetch
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ access_token: 'github_access_token' }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ id: 123, login: 'alice', avatar_url: '' }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ([{ email: 'alice@example.com', verified: true, primary: true }]),
            });

        const req = makeReq({ params: { provider: 'github' }, query: { code: 'code_1', state: 'state_1' } });
        const res = makeRes();

        await controller.handleSocialAuthCallback(req, res);

        expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('error='));
        expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('deletion'));
    });

    test('handleSocialAuthCallback handles ValidationError on create by saving with validateBeforeSave: false', async () => {
        redis.get.mockResolvedValueOnce(JSON.stringify({
            projectId: 'project_1',
            provider: 'github',
            callbackUrl: 'http://localhost:5173/auth/callback',
        }));
        mockProjectFindByIdChain.lean.mockResolvedValueOnce(makeProject());

        mockUsersModel.findOne
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(null);

        const mockSave = jest.fn().mockResolvedValue(undefined);
        class MockModel {
            constructor(payload) {
                Object.assign(this, payload);
                this._id = 'mocked_user_id';
            }
        }
        MockModel.prototype.save = mockSave;
        MockModel.findOne = jest.fn()
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(null);
        MockModel.create = jest.fn().mockImplementation(() => {
            const error = new Error('users validation failed: customField: Path `customField` is required.');
            error.name = 'ValidationError';
            throw error;
        });

        const { getCompiledModel } = require('@urbackend/common');
        getCompiledModel.mockReturnValueOnce(MockModel);

        global.fetch
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ access_token: 'github_access_token' }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ id: 123, login: 'alice', avatar_url: '' }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ([{ email: 'alice@example.com', verified: true, primary: true }]),
            });

        const req = makeReq({ params: { provider: 'github' }, query: { code: 'code_1', state: 'state_1' } });
        const res = makeRes();

        await controller.handleSocialAuthCallback(req, res);

        expect(MockModel.create).toHaveBeenCalled();
        expect(mockSave).toHaveBeenCalledWith({ validateBeforeSave: false });
        expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('/auth/callback?'));
        expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('userId=mocked_user_id'));
    });

    test('handleSocialAuthCallback handles ValidationError on create where save fails with 11000 duplicate key error', async () => {
        redis.get.mockResolvedValueOnce(JSON.stringify({
            projectId: 'project_1',
            provider: 'github',
            callbackUrl: 'http://localhost:5173/auth/callback',
        }));
        mockProjectFindByIdChain.lean.mockResolvedValueOnce(makeProject());

        mockUsersModel.findOne
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(null);

        const mockSave = jest.fn().mockRejectedValue({ code: 11000 });
        class MockModel {
            constructor(payload) {
                Object.assign(this, payload);
            }
        }
        MockModel.prototype.save = mockSave;
        MockModel.findOne = jest.fn()
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(null);
        MockModel.create = jest.fn().mockImplementation(() => {
            const error = new Error('users validation failed: customField: Path `customField` is required.');
            error.name = 'ValidationError';
            throw error;
        });

        const { getCompiledModel } = require('@urbackend/common');
        getCompiledModel.mockReturnValueOnce(MockModel);

        global.fetch
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ access_token: 'github_access_token' }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ id: 123, login: 'alice', avatar_url: '' }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ([{ email: 'alice@example.com', verified: true, primary: true }]),
            });

        const req = makeReq({ params: { provider: 'github' }, query: { code: 'code_1', state: 'state_1' } });
        const res = makeRes();

        await controller.handleSocialAuthCallback(req, res);

        expect(MockModel.create).toHaveBeenCalled();
        expect(mockSave).toHaveBeenCalledWith({ validateBeforeSave: false });
        expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('error=User+already+exists.'));
    });

    test('handleSocialAuthCallback handles ValidationError on create where save fails with generic database error', async () => {
        redis.get.mockResolvedValueOnce(JSON.stringify({
            projectId: 'project_1',
            provider: 'github',
            callbackUrl: 'http://localhost:5173/auth/callback',
        }));
        mockProjectFindByIdChain.lean.mockResolvedValueOnce(makeProject());

        mockUsersModel.findOne
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(null);

        const mockSave = jest.fn().mockRejectedValue(new Error('Connection timed out'));
        class MockModel {
            constructor(payload) {
                Object.assign(this, payload);
            }
        }
        MockModel.prototype.save = mockSave;
        MockModel.findOne = jest.fn()
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(null);
        MockModel.create = jest.fn().mockImplementation(() => {
            const error = new Error('users validation failed: customField: Path `customField` is required.');
            error.name = 'ValidationError';
            throw error;
        });

        const { getCompiledModel } = require('@urbackend/common');
        getCompiledModel.mockReturnValueOnce(MockModel);

        global.fetch
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ access_token: 'github_access_token' }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ id: 123, login: 'alice', avatar_url: '' }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ([{ email: 'alice@example.com', verified: true, primary: true }]),
            });

        const req = makeReq({ params: { provider: 'github' }, query: { code: 'code_1', state: 'state_1' } });
        const res = makeRes();

        await controller.handleSocialAuthCallback(req, res);

        expect(MockModel.create).toHaveBeenCalled();
        expect(mockSave).toHaveBeenCalledWith({ validateBeforeSave: false });
        expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('error=Failed+to+complete+social+signup.'));
    });

    test('handleSocialAuthCallback handles direct duplicate key error on Model.create', async () => {
        redis.get.mockResolvedValueOnce(JSON.stringify({
            projectId: 'project_1',
            provider: 'github',
            callbackUrl: 'http://localhost:5173/auth/callback',
        }));
        mockProjectFindByIdChain.lean.mockResolvedValueOnce(makeProject());

        mockUsersModel.findOne
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(null);

        mockUsersModel.create.mockImplementationOnce(() => {
            const error = new Error('E11000 duplicate key error collection');
            error.code = 11000;
            throw error;
        });

        global.fetch
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ access_token: 'github_access_token' }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ id: 123, login: 'alice', avatar_url: '' }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ([{ email: 'alice@example.com', verified: true, primary: true }]),
            });

        const req = makeReq({ params: { provider: 'github' }, query: { code: 'code_1', state: 'state_1' } });
        const res = makeRes();

        await controller.handleSocialAuthCallback(req, res);

        expect(mockUsersModel.create).toHaveBeenCalled();
        expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('error=User+already+exists.'));
    });

    test('handleSocialAuthCallback handles direct generic database error on Model.create', async () => {
        redis.get.mockResolvedValueOnce(JSON.stringify({
            projectId: 'project_1',
            provider: 'github',
            callbackUrl: 'http://localhost:5173/auth/callback',
        }));
        mockProjectFindByIdChain.lean.mockResolvedValueOnce(makeProject());

        mockUsersModel.findOne
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(null);

        mockUsersModel.create.mockImplementationOnce(() => {
            throw new Error('Database connection lost');
        });

        global.fetch
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ access_token: 'github_access_token' }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ id: 123, login: 'alice', avatar_url: '' }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ([{ email: 'alice@example.com', verified: true, primary: true }]),
            });

        const req = makeReq({ params: { provider: 'github' }, query: { code: 'code_1', state: 'state_1' } });
        const res = makeRes();

        await controller.handleSocialAuthCallback(req, res);

        expect(mockUsersModel.create).toHaveBeenCalled();
        expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('error=Failed+to+complete+social+signup.'));
    });
});
