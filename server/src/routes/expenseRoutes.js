import express from 'express';
import { authenticateToken } from '../middleware/auth.js';
import { requireAdmin, requireStaffOrAdmin } from '../middleware/roleGuard.js';
import {
  listExpenseEntries,
  createExpenseEntry,
  updateExpenseEntry,
  deleteExpenseEntry,
} from '../controllers/expenseController.js';

const router = express.Router();

router.use(authenticateToken);

router.get('/', requireStaffOrAdmin, listExpenseEntries);
router.post('/', requireStaffOrAdmin, createExpenseEntry);
router.put('/:id', requireStaffOrAdmin, updateExpenseEntry);
router.delete('/:id', requireAdmin, deleteExpenseEntry);

export default router;
