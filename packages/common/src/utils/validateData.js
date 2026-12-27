const mongoose = require('mongoose');

const FORMAT_REGEX = {
    email: /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/,

    url: /^(https?:\/\/)([\w-]+(\.[\w-]+)+)(:\d+)?(\/[\w\-.~:/?#[\]@!$&'()*+,;=%]*)?$/,

    color: /^#[0-9A-Fa-f]{6}$/,

    slug: /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
};

const normalizeKey = (key) => String(key || '').replace(/\uFEFF/g, '').trim();

const buildIncomingMaps = (incomingData = {}) => {
    const normalizedValueMap = new Map();
    const canonicalKeyMap = new Map();

    for (const [rawKey, value] of Object.entries(incomingData)) {
        const normalized = normalizeKey(rawKey);
        if (!normalized) continue;
        if (!normalizedValueMap.has(normalized)) {
            normalizedValueMap.set(normalized, value);
            canonicalKeyMap.set(normalized, rawKey);
        }
    }

    return { normalizedValueMap, canonicalKeyMap };
};

// Recursive data validator for schema fields
function validateField(value, field) {
    if (field.required && (value === undefined || value === null)) {
        return `Field '${field.key}' is required.`;
    }
    if (value === undefined || value === null) return null;

    switch (field.type) {
        case 'String':
            if (typeof value !== 'string') {
                return `Field '${field.key}' must be a String.`;
            }

            if (field.format) {
                const regex = FORMAT_REGEX[field.format];

                if (regex && !regex.test(value)) {
                    if (field.format === 'email') {
                        return `Field '${field.key}' must be a valid email (e.g., user@example.com).`;
                    }
                    return `Field '${field.key}' must match format '${field.format}'.`;
                }
            }
            break;

        case 'Number':
            if (typeof value !== 'number') {
                return `Field '${field.key}' must be a Number.`;
            }
            break;

        case 'Boolean':
            if (typeof value !== 'boolean') {
                return `Field '${field.key}' must be a Boolean.`;
            }
            break;

        case 'Date':
            if (isNaN(Date.parse(value))) {
                return `Field '${field.key}' must be a valid Date.`;
            }
            break;

        case 'Object':
            if (typeof value !== 'object' || Array.isArray(value)) {
                return `Field '${field.key}' must be an Object.`;
            }
            if (field.fields && field.fields.length > 0) {
                for (const subField of field.fields) {
                    const err = validateField(value[subField.key], subField);
                    if (err) return err;
                }
            }
            break;

        case 'Array':
            if (!Array.isArray(value)) {
                return `Field '${field.key}' must be an Array.`;
            }
            if (field.items) {
                for (let i = 0; i < value.length; i++) {
                    const itemField = {
                        key: `${field.key}[${i}]`,
                        type: field.items.type,
                        required: false,
                        fields: field.items.fields || undefined,
                    };
                    const err = validateField(value[i], itemField);
                    if (err) return err;
                }
            }
            break;

        case 'Ref':
            if (typeof value !== 'string' || !mongoose.Types.ObjectId.isValid(value)) {
                return `Field '${field.key}' must be a valid reference ID (ObjectId).`;
            }
            break;
    }

    return null;
}

// Validate incoming data against schema rules
function validateData(incomingData, schemaRules) {
    const cleanData = { ...incomingData };
    const { normalizedValueMap } = buildIncomingMaps(incomingData);

    for (const field of schemaRules) {
        const fieldKey = normalizeKey(field.key);
        let value = normalizedValueMap.has(fieldKey)
            ? normalizedValueMap.get(fieldKey)
            : incomingData[field.key];

      if (
        (value === undefined || value === null) &&
        !field.required &&
        field.default !== undefined
        ) {
          value = field.default;
        }
      
        // ✅ FIX: trim BEFORE validation and storage
        if (field.type === 'String' && typeof value === 'string') {
            value = value.trim();
        }

        const error = validateField(value, field);
        if (error) return { error };

        if (value !== undefined) {
            cleanData[field.key] = value;
        }
    }

    return { cleanData };
}

// Validate partial update data
function validateUpdateData(incomingData, schemaRules) {
    const updateData = { ...incomingData };
    const { normalizedValueMap } = buildIncomingMaps(incomingData);
    const normalizedSchemaMap = new Map(
        schemaRules.map((f) => [normalizeKey(f.key), f])
    );

    for (const [normalizedKey, valueRaw] of normalizedValueMap.entries()) {
        const fieldRule = normalizedSchemaMap.get(normalizedKey);
        if (!fieldRule) continue;

        let value = valueRaw;

        // ✅ FIX here also
        if (fieldRule.type === 'String' && typeof value === 'string') {
            value = value.trim();
        }

        const tempField = { ...fieldRule, required: false };
        const error = validateField(value, tempField);
        if (error) return { error };

        updateData[fieldRule.key] = value;
    }

    return { updateData };
}

const ALLOWED_UPDATE_OPERATORS = new Set([
    '$set',
    '$inc',
    '$unset',
    '$push',
    '$pull',
    '$addToSet',
]);

const DEFAULT_PROTECTED_UPDATE_FIELDS = new Set([
    '_id',
    '__v',
    'isDeleted',
    'deletedAt',
]);

const hasUpdateOperators = (incomingData) => {
    if (!incomingData || typeof incomingData !== 'object' || Array.isArray(incomingData)) {
        return false;
    }
    return Object.keys(incomingData).some((k) => k.startsWith('$'));
};

/**
 * Validates a MongoDB operator update payload (`$set`, `$inc`, `$unset`, `$push`, `$pull`, `$addToSet`).
 * Rejects unknown `$` operators, protected fields, and type mismatches against collection schema rules.
 */
function validateAtomicUpdate(incomingData, schemaRules = [], options = {}) {
    if (!incomingData || typeof incomingData !== 'object' || Array.isArray(incomingData)) {
        return { error: 'Update payload must be a plain object.' };
    }

    const protectedFields = new Set([
        ...DEFAULT_PROTECTED_UPDATE_FIELDS,
        ...(Array.isArray(options.protectedFields) ? options.protectedFields : []),
    ]);

    const normalizedSchemaMap = new Map(
        (schemaRules || []).map((f) => [normalizeKey(f.key), f])
    );

    const keys = Object.keys(incomingData);
    if (keys.length === 0) {
        return { error: 'Update payload cannot be empty.' };
    }

    const updateDoc = {};

    for (const op of keys) {
        if (!op.startsWith('$')) {
            return {
                error: `Cannot mix plain field '${op}' with update operators. Wrap it inside '$set'.`,
            };
        }
        if (!ALLOWED_UPDATE_OPERATORS.has(op)) {
            return { error: `Update operator '${op}' is not allowed.` };
        }

        const opBody = incomingData[op];
        if (!opBody || typeof opBody !== 'object' || Array.isArray(opBody)) {
            return { error: `Operator '${op}' requires a plain object payload.` };
        }

        const cleanOpBody = {};

        for (const [rawField, rawVal] of Object.entries(opBody)) {
            const fieldKey = normalizeKey(rawField);
            if (!fieldKey || fieldKey.startsWith('$') || fieldKey === '__proto__' || fieldKey === 'constructor' || fieldKey === 'prototype') {
                return { error: `Invalid field name '${rawField}' in '${op}'.` };
            }
            const isProtectedPath = [...protectedFields].some(
                (prot) =>
                    fieldKey === prot ||
                    fieldKey.startsWith(`${prot}.`) ||
                    prot.startsWith(`${fieldKey}.`)
            );
            if (isProtectedPath) {
                return { error: `Field '${fieldKey}' cannot be modified via '${op}'.` };
            }

            const rule = normalizedSchemaMap.get(fieldKey);

            if (op === '$inc') {
                if (typeof rawVal !== 'number' || !Number.isFinite(rawVal)) {
                    return { error: `Field '${fieldKey}' in '$inc' must be a finite number.` };
                }
                if (rule && rule.type !== 'Number') {
                    return { error: `Field '${fieldKey}' must have type 'Number' to use '$inc'.` };
                }
                cleanOpBody[rule ? rule.key : fieldKey] = rawVal;
            } else if (op === '$unset') {
                if (rule && rule.required) {
                    return { error: `Required field '${fieldKey}' cannot be unset.` };
                }
                cleanOpBody[rule ? rule.key : fieldKey] = '';
            } else if (op === '$set') {
                let value = rawVal;
                if (rule) {
                    if (rule.type === 'String' && typeof value === 'string') {
                        value = value.trim();
                    }
                    const err = validateField(value, { ...rule, required: false });
                    if (err) return { error: err };
                }
                cleanOpBody[rule ? rule.key : fieldKey] = value;
            } else if (op === '$push' || op === '$addToSet') {
                if (rule && rule.type !== 'Array') {
                    return { error: `Field '${fieldKey}' must have type 'Array' to use '${op}'.` };
                }
                if (rule && rule.items) {
                    const itemField = {
                        key: `${rule.key}[]`,
                        type: rule.items.type,
                        required: false,
                        fields: rule.items.fields || undefined,
                    };
                    const isEachModifier =
                        rawVal &&
                        typeof rawVal === 'object' &&
                        !Array.isArray(rawVal) &&
                        Array.isArray(rawVal.$each) &&
                        Object.keys(rawVal).every((k) => k === '$each');
                    if (rawVal && typeof rawVal === 'object' && !Array.isArray(rawVal) && !isEachModifier) {
                        const unsafeMod = Object.keys(rawVal).find((k) => k.startsWith('$'));
                        if (unsafeMod) {
                            return { error: `Modifier '${unsafeMod}' is not allowed inside '${op}'.` };
                        }
                    }
                    const itemsToCheck = isEachModifier ? rawVal.$each : [rawVal];
                    for (const item of itemsToCheck) {
                        const err = validateField(item, itemField);
                        if (err) return { error: err };
                    }
                }
                cleanOpBody[rule ? rule.key : fieldKey] = rawVal;
            } else if (op === '$pull') {
                if (rule && rule.type !== 'Array') {
                    return { error: `Field '${fieldKey}' must have type 'Array' to use '$pull'.` };
                }
                cleanOpBody[rule ? rule.key : fieldKey] = rawVal;
            }
        }

        if (Object.keys(cleanOpBody).length > 0) {
            updateDoc[op] = cleanOpBody;
        }
    }

    if (Object.keys(updateDoc).length === 0) {
        return { error: 'Update payload cannot be empty.' };
    }

    return { updateDoc };
}

module.exports = {
    validateField,
    validateData,
    validateUpdateData,
    validateAtomicUpdate,
    hasUpdateOperators,
    ALLOWED_UPDATE_OPERATORS,
};