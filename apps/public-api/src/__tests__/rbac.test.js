jest.mock('@urbackend/common', () => ({
    AppError: class AppError extends Error {
        constructor(statusCode, message, error) {
            super(message);
            this.statusCode = statusCode;
            this.error = error;
            this.isOperational = true;
        }
    },
    getConnection: jest.fn(),
    getCompiledModel: jest.fn(),
}));

const authorizeReadOperation = require('../middlewares/authorizeReadOperation');
const authorizeWriteOperation = require('../middlewares/authorizeWriteOperation');

const makeRes = () => ({});
const runMiddleware = (mw, req) =>
    new Promise((resolve) => {
        mw(req, makeRes(), (err) => resolve(err || null));
    });

describe('Role-aware RLS (RBAC)', () => {
    const baseProject = (rlsOverrides = {}) => ({
        collections: [
            {
                name: 'qr_codes',
                model: [{ key: 'userId', type: 'String' }],
                rls: {
                    enabled: true,
                    mode: 'private',
                    ownerField: 'userId',
                    requireAuthForWrite: true,
                    readRoles: [],
                    writeRoles: [],
                    deleteRoles: [],
                    bypassRoles: [],
                    ...rlsOverrides,
                },
            },
        ],
    });

    test('bypassRoles skips private read filter', async () => {
        const req = {
            keyRole: 'publishable',
            params: { collectionName: 'qr_codes' },
            project: baseProject({ bypassRoles: ['admin', 'super_admin'] }),
            authUser: { userId: 'u1', role: 'admin' },
        };
        const err = await runMiddleware(authorizeReadOperation, req);
        expect(err).toBeNull();
        expect(req.rlsFilter).toEqual({});
    });

    test('readRoles blocks non-matching role with 403 and unauthenticated with 401', async () => {
        const unauthReq = {
            keyRole: 'publishable',
            params: { collectionName: 'qr_codes' },
            project: baseProject({ readRoles: ['manager', 'admin'] }),
            authUser: null,
        };
        const err1 = await runMiddleware(authorizeReadOperation, unauthReq);
        expect(err1.statusCode).toBe(401);

        const wrongRoleReq = {
            keyRole: 'publishable',
            params: { collectionName: 'qr_codes' },
            project: baseProject({ readRoles: ['manager', 'admin'] }),
            authUser: { userId: 'u2', role: 'member' },
        };
        const err2 = await runMiddleware(authorizeReadOperation, wrongRoleReq);
        expect(err2.statusCode).toBe(403);
    });

    test('writeRoles and deleteRoles gate write operations independently', async () => {
        const writeReq = {
            keyRole: 'publishable',
            method: 'POST',
            path: '/qr_codes',
            params: { collectionName: 'qr_codes' },
            body: { name: 'Test' },
            project: baseProject({ writeRoles: ['manager'], deleteRoles: ['admin'] }),
            authUser: { userId: 'u1', role: 'member' },
        };
        expect((await runMiddleware(authorizeWriteOperation, writeReq)).statusCode).toBe(403);

        const delReq = {
            keyRole: 'publishable',
            method: 'DELETE',
            path: '/qr_codes/507f1f77bcf86cd799439011',
            params: { collectionName: 'qr_codes', id: '507f1f77bcf86cd799439011' },
            project: baseProject({ writeRoles: ['manager'], deleteRoles: ['admin'] }),
            authUser: { userId: 'u1', role: 'manager' },
        };
        expect((await runMiddleware(authorizeWriteOperation, delReq)).statusCode).toBe(403);
    });

    test('blocks atomic operator mutation of ownerField under pk_live', async () => {
        const req = {
            keyRole: 'publishable',
            method: 'PATCH',
            path: '/qr_codes/507f1f77bcf86cd799439011',
            params: { collectionName: 'qr_codes', id: '507f1f77bcf86cd799439011' },
            body: { $set: { userId: 'attacker' } },
            project: baseProject(),
            authUser: { userId: 'u1', role: 'user' },
        };
        const err = await runMiddleware(authorizeWriteOperation, req);
        expect(err.statusCode).toBe(403);
    });

    test('allows atomic $inc under pk_live for document owner', async () => {
        const req = {
            keyRole: 'publishable',
            method: 'PATCH',
            path: '/qr_codes/507f1f77bcf86cd799439011',
            params: { collectionName: 'qr_codes', id: '507f1f77bcf86cd799439011' },
            body: { $inc: { total_scans: 1 } },
            project: baseProject(),
            authUser: { userId: 'u1', role: 'user' },
        };
        const err = await runMiddleware(authorizeWriteOperation, req);
        expect(err).toBeNull();
        expect(req.rlsFilter).toEqual({ userId: 'u1' });
    });

    test('upsert enforces ownerField matching under pk_live', async () => {
        const badReq = {
            keyRole: 'publishable',
            method: 'POST',
            path: '/qr_codes/upsert',
            params: { collectionName: 'qr_codes' },
            body: { filter: { userId: 'other' }, data: { name: 'x' } },
            project: baseProject(),
            authUser: { userId: 'u1', role: 'user' },
        };
        expect((await runMiddleware(authorizeWriteOperation, badReq)).statusCode).toBe(403);

        const okReq = {
            keyRole: 'publishable',
            method: 'POST',
            path: '/qr_codes/upsert',
            params: { collectionName: 'qr_codes' },
            body: { filter: { slug: 'home' }, data: { name: 'Home' } },
            project: baseProject(),
            authUser: { userId: 'u1', role: 'user' },
        };
        expect(await runMiddleware(authorizeWriteOperation, okReq)).toBeNull();
        expect(okReq.rlsFilter).toEqual({ userId: 'u1' });
    });
});
