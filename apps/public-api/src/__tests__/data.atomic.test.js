const {
    validateAtomicUpdate,
    hasUpdateOperators,
} = require('../../../../packages/common/src/utils/validateData');

describe('validateAtomicUpdate & hasUpdateOperators', () => {
    const schemaRules = [
        { key: 'title', type: 'String', required: true },
        { key: 'total_scans', type: 'Number', required: false },
        { key: 'tags', type: 'Array', required: false, items: { type: 'String' } },
        { key: 'ownerId', type: 'String', required: false },
    ];

    test('hasUpdateOperators detects $-prefixed keys only', () => {
        expect(hasUpdateOperators({ title: 'Hi' })).toBe(false);
        expect(hasUpdateOperators({ $inc: { total_scans: 1 } })).toBe(true);
        expect(hasUpdateOperators(null)).toBe(false);
        expect(hasUpdateOperators([])).toBe(false);
    });

    test('allows valid $inc on Number field', () => {
        const res = validateAtomicUpdate({ $inc: { total_scans: 1 } }, schemaRules);
        expect(res.error).toBeUndefined();
        expect(res.updateDoc).toEqual({ $inc: { total_scans: 1 } });
    });

    test('rejects $inc on non-Number field or non-finite value', () => {
        expect(validateAtomicUpdate({ $inc: { title: 1 } }, schemaRules).error).toMatch(/Number/);
        expect(validateAtomicUpdate({ $inc: { total_scans: '1' } }, schemaRules).error).toMatch(/finite number/);
        expect(validateAtomicUpdate({ $inc: { total_scans: Infinity } }, schemaRules).error).toMatch(/finite number/);
    });

    test('rejects unknown/unsafe operators and mixing plain fields', () => {
        expect(validateAtomicUpdate({ $where: { x: 1 } }, schemaRules).error).toMatch(/not allowed/);
        expect(validateAtomicUpdate({ $rename: { title: 'x' } }, schemaRules).error).toMatch(/not allowed/);
        expect(validateAtomicUpdate({ title: 'hi', $inc: { total_scans: 1 } }, schemaRules).error).toMatch(/Cannot mix/);
    });

    test('blocks protected fields including isDeleted, deletedAt, _id, and RLS ownerField', () => {
        expect(validateAtomicUpdate({ $set: { isDeleted: true } }, schemaRules).error).toMatch(/cannot be modified/);
        expect(validateAtomicUpdate({ $unset: { deletedAt: '' } }, schemaRules).error).toMatch(/cannot be modified/);
        expect(validateAtomicUpdate({ $set: { _id: 'abc' } }, schemaRules).error).toMatch(/cannot be modified/);
        expect(
            validateAtomicUpdate({ $set: { ownerId: 'other' } }, schemaRules, { protectedFields: ['ownerId'] }).error
        ).toMatch(/cannot be modified/);
        expect(
            validateAtomicUpdate({ $set: { profile: { userId: 'other' } } }, schemaRules, { protectedFields: ['profile.userId'] }).error
        ).toMatch(/cannot be modified/);
        expect(
            validateAtomicUpdate({ $set: { 'profile.userId': 'other' } }, schemaRules, { protectedFields: ['profile.userId'] }).error
        ).toMatch(/cannot be modified/);
        expect(
            validateAtomicUpdate({ $set: { 'profile.displayName': 'Ok' } }, schemaRules, { protectedFields: ['profile.userId'] }).error
        ).toBeUndefined();
    });

    test('validates $unset against required fields', () => {
        expect(validateAtomicUpdate({ $unset: { title: '' } }, schemaRules).error).toMatch(/Required field/);
        const ok = validateAtomicUpdate({ $unset: { total_scans: 1 } }, schemaRules);
        expect(ok.error).toBeUndefined();
        expect(ok.updateDoc).toEqual({ $unset: { total_scans: '' } });
    });

    test('validates $push / $addToSet / $pull on Array fields and supports $each', () => {
        expect(validateAtomicUpdate({ $push: { title: 'x' } }, schemaRules).error).toMatch(/Array/);
        expect(validateAtomicUpdate({ $push: { tags: 123 } }, schemaRules).error).toMatch(/String/);
        const ok = validateAtomicUpdate({ $addToSet: { tags: { $each: ['qr', 'v2'] } } }, schemaRules);
        expect(ok.error).toBeUndefined();
        expect(ok.updateDoc).toEqual({ $addToSet: { tags: { $each: ['qr', 'v2'] } } });
    });
});
