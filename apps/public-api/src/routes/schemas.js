const express = require('express');
const router = express.Router();
const verifyApiKey = require('../middlewares/verifyApiKey');
const requireSecretKey = require('../middlewares/requireSecretKey');
const projectRateLimiter = require('../middlewares/projectRateLimiter');
const {
  listSchemas,
  checkSchema,
  createSchema,
  updateSchema,
  updateSchemaRls,
  deleteSchema,
} = require("../controllers/schema.controller");

// GET ALL SCHEMAS
router.get('/', verifyApiKey, projectRateLimiter, listSchemas);

// GET REQ FETCH SCHEMA
router.get('/:collectionName', verifyApiKey, projectRateLimiter, checkSchema);

// POST REQ CREATE SCHEMA
router.post('/', verifyApiKey, projectRateLimiter, requireSecretKey, createSchema);

// PUT REQ UPDATE SCHEMA
router.put('/:collectionName', verifyApiKey, projectRateLimiter, requireSecretKey, updateSchema);

// PATCH REQ UPDATE SCHEMA RLS
router.patch('/:collectionName/rls', verifyApiKey, projectRateLimiter, requireSecretKey, updateSchemaRls);

// DELETE REQ DELETE SCHEMA
router.delete('/:collectionName', verifyApiKey, projectRateLimiter, requireSecretKey, deleteSchema);

module.exports = router;
