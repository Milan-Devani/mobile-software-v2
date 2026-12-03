
import { v4 as uuidv4 } from 'uuid';
import { getSupabase, isSupabaseConfigured } from '../config/supabase.js';

const SETTINGS_FALLBACK_KEY = 'expense_entries_fallback_v1';

const round2 = (val) => Math.round((Number(val || 0) + Number.EPSILON) * 100) / 100;

const toIsoDateTime = (val) => {
  if (!val) return new Date().toISOString();
  const d = new Date(val);
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
};

const resolveSaleTimestamp = (sale) => {
  const invDate = sale?.invoice_date ? String(sale.invoice_date).slice(0, 10) : '';
  const createdStr = sale?.created_at ? String(sale.created_at) : '';
  if (invDate && createdStr && createdStr.startsWith(invDate)) {
    return createdStr;
  }
  if (invDate && /^\d{4}-\d{2}-\d{2}$/.test(invDate)) {
    return `${invDate}T12:00:00.000Z`;
  }
  return createdStr || new Date().toISOString();
};

export const setupExpenseRepo = (getLocalDb, supabaseHelpers = {}, getSettingsRepo = null, ensureFreshSync = null) => {
  const { safeInsert, safeUpdate, safeDelete } = supabaseHelpers;
  let hydratedFallback = false;

  const ensureCollection = async () => {
    const localDb = getLocalDb();
    if (!localDb) return;
    localDb.expense_entries = localDb.expense_entries || [];

    if (!hydratedFallback && getSettingsRepo) {
      hydratedFallback = true;
      try {
        if (localDb.expense_entries.length === 0) {
          const saved = await getSettingsRepo().get(SETTINGS_FALLBACK_KEY);
          if (Array.isArray(saved) && saved.length > 0) {
            localDb.expense_entries = saved;
          }
        }
      } catch (_) {}
    }
  };

  const persistFallback = async () => {
    try {
      const localDb = getLocalDb();
      const settingsRepo = getSettingsRepo?.();
      if (localDb && settingsRepo) {
        await settingsRepo.set(
          SETTINGS_FALLBACK_KEY,
          (localDb.expense_entries || []).slice(0, 5000),
          'Simple expense tracker fallback cache'
        );
      }
    } catch (_) {}
  };

  const syncShopEntriesFromSupabase = async (shopId) => {
    if (!isSupabaseConfigured()) return;
    try {
      const { data, error } = await getSupabase()
        .from('expense_entries')
        .select('*')
        .eq('shop_id', shopId)
        .limit(5000);
      if (!error && Array.isArray(data)) {
        const localDb = getLocalDb();
        const existingLocal = (localDb.expense_entries || []).filter((e) => e.shop_id === shopId);
        // Auto-promote fallback rows created before SQL migration is applied
        if (data.length === 0 && existingLocal.length > 0 && getSettingsRepo) {
          const fallbackRows = await getSettingsRepo()?.get(SETTINGS_FALLBACK_KEY);
          if (Array.isArray(fallbackRows) && fallbackRows.length > 0) {
            const promoted = await safeInsert('expense_entries', existingLocal);
            if (promoted) {
              await getSettingsRepo()?.set(SETTINGS_FALLBACK_KEY, [], 'Promoted to expense_entries table');
              return;
            }
          }
        }
        const others = (localDb.expense_entries || []).filter((e) => e.shop_id !== shopId);
        localDb.expense_entries = [...data, ...others];
      }
    } catch (_) {}
  };

  const isPrimaryShopId = (localDb, shopId) => {
    const shops = localDb?.shops || [];
    const primary = shops[0];
    return !primary || primary.id === shopId;
  };

  /**
   * Builds unified chronological entries combining:
   * 1. Manual entries from `expense_entries` (GIVE + GOT)
   * 2. Automatic GOT (Credit) entries from completed Mobile Repair Payments
   * 3. Automatic GOT (Credit) entries from direct Item/Phone Sales
   */
  const buildUnifiedRowsForShop = (localDb, shopId) => {
    const primaryShop = isPrimaryShopId(localDb, shopId);

    const jobsById = new Map((localDb.repair_jobs || []).map((j) => [j.id, j]));
    const customersById = new Map((localDb.customers || []).map((c) => [c.id, c]));
    const devicesById = new Map((localDb.devices || []).map((d) => [d.id, d]));

    const belongsToShop = (recordShopId) =>
      recordShopId ? recordShopId === shopId : primaryShop;

    // 1. Manual entries
    const manualRows = (localDb.expense_entries || [])
      .filter((e) => e.shop_id === shopId)
      .map((e) => ({
        id: e.id,
        shop_id: e.shop_id,
        entry_type: String(e.entry_type || 'GIVE').toUpperCase(),
        source_type: 'MANUAL',
        source_id: null,
        category: e.category || (e.entry_type === 'GOT' ? 'Other Income' : 'Other Expense'),
        amount: round2(e.amount),
        payment_mode: String(e.payment_mode || 'CASH').toUpperCase(),
        description: e.description || '',
        reference_no: e.reference_no || '',
        customer_name: '',
        entry_date: e.entry_date || e.created_at,
        created_by_name: e.created_by_name || 'Staff',
        created_at: e.created_at,
        link_path: null,
        is_auto: false,
      }));

    // 2. Automatic Got Money from Mobile Repair Payments
    const repairRows = (localDb.payments || [])
      .filter((p) => {
        if (Number(p.amount || 0) <= 0) return false;
        if (p.payment_status && String(p.payment_status).toUpperCase() !== 'COMPLETED') return false;
        const job = jobsById.get(p.job_id);
        return belongsToShop(job?.shop_id);
      })
      .map((p) => {
        const job = jobsById.get(p.job_id) || {};
        const customer = customersById.get(p.customer_id || job.customer_id) || {};
        const device = devicesById.get(job.device_id) || {};
        const deviceLabel = [device.brand, device.model].filter(Boolean).join(' ').trim();
        const custLabel = customer.full_name || 'Customer';
        const jobLabel = job.job_number || 'Repair Job';

        return {
          id: `auto-repair-${p.id}`,
          shop_id: shopId,
          entry_type: 'GOT',
          source_type: 'AUTO_REPAIR',
          source_id: p.id,
          category: 'Mobile Repair',
          amount: round2(p.amount),
          payment_mode: String(p.payment_method || 'CASH').toUpperCase(),
          description: [
            `${jobLabel}${deviceLabel ? ` (${deviceLabel})` : ''}`,
            custLabel,
            p.notes ? String(p.notes).trim() : '',
          ]
            .filter(Boolean)
            .join(' • '),
          reference_no: p.payment_number || jobLabel,
          customer_name: custLabel,
          entry_date: p.paid_at || p.created_at,
          created_by_name: 'Auto (Repair)',
          created_at: p.created_at || p.paid_at,
          link_path: job.id ? `/jobs/${job.id}` : '/payments',
          is_auto: true,
        };
      });

    // 3. Automatic Got Money from Sell / Item Invoices
    const saleRows = (localDb.sales || [])
      .filter((s) => {
        if (!belongsToShop(s.shop_id)) return false;
        const total = Number(s.total_amount ?? s.total ?? 0);
        const bal = Number(s.balance_due ?? s.balance_amount ?? 0);
        const collected = Math.max(0, total - bal);
        return (collected > 0 ? collected : total) > 0;
      })
      .map((s) => {
        const total = Number(s.total_amount ?? s.total ?? 0);
        const bal = Number(s.balance_due ?? s.balance_amount ?? 0);
        const collected = Math.max(0, total - bal);
        const amount = round2(collected > 0 ? collected : total);

        const items = Array.isArray(s.items) ? s.items : [];
        const firstItem = items[0]?.name || items[0]?.item_name || 'Item Sale';
        const itemSummary = items.length > 1 ? `${firstItem} +${items.length - 1} more` : firstItem;
        const custLabel = s.customer_name || 'Walk-in Customer';
        const invLabel = s.invoice_number || (s.invoice_no_seq ? `Bill #${s.invoice_no_seq}` : 'Sale Bill');

        return {
          id: `auto-sale-${s.id}`,
          shop_id: shopId,
          entry_type: 'GOT',
          source_type: 'AUTO_SALE',
          source_id: s.id,
          category: 'Item Sale',
          amount,
          payment_mode: String(s.payment_mode || 'CASH').toUpperCase(),
          description: [`${invLabel} — ${itemSummary}`, custLabel].filter(Boolean).join(' • '),
          reference_no: invLabel,
          customer_name: custLabel,
          entry_date: resolveSaleTimestamp(s),
          created_by_name: s.issued_by_name || 'Auto (Sale)',
          created_at: s.created_at || resolveSaleTimestamp(s),
          link_path: '/sales',
          is_auto: true,
        };
      });

    return [...manualRows, ...repairRows, ...saleRows];
  };

  const expenseEntries = {
    listUnified: async (
      shopId,
      {
        search = '',
        entryType = 'ALL',
        sourceType = 'ALL',
        category = 'ALL',
        paymentMode = 'ALL',
        startDate = '',
        endDate = '',
        page = 1,
        limit = 25,
      } = {}
    ) => {
      if (ensureFreshSync) await ensureFreshSync(3000);
      await ensureCollection();
      await syncShopEntriesFromSupabase(shopId);

      const localDb = getLocalDb();
      const allRows = buildUnifiedRowsForShop(localDb, shopId);

      // Compute all-time stats + category list across all shop entries
      let totalGotAll = 0;
      let totalGiveAll = 0;
      let repairGotAll = 0;
      let saleGotAll = 0;
      let manualGotAll = 0;
      let gotCountAll = 0;
      let giveCountAll = 0;
      const categoriesSet = new Set();

      for (const r of allRows) {
        if (r.category) categoriesSet.add(r.category);
        if (r.entry_type === 'GOT') {
          totalGotAll += r.amount;
          gotCountAll += 1;
          if (r.source_type === 'AUTO_REPAIR') repairGotAll += r.amount;
          else if (r.source_type === 'AUTO_SALE') saleGotAll += r.amount;
          else manualGotAll += r.amount;
        } else {
          totalGiveAll += r.amount;
          giveCountAll += 1;
        }
      }

      const startMs = startDate
        ? (startDate.length === 10 ? new Date(`${startDate}T00:00:00`) : new Date(startDate)).getTime()
        : null;
      const endMs = endDate
        ? (endDate.length === 10 ? new Date(`${endDate}T23:59:59.999`) : new Date(endDate)).getTime()
        : null;

      let filtered = allRows.filter((r) => {
        if (startMs !== null && !Number.isNaN(startMs)) {
          const ts = new Date(r.entry_date || r.created_at).getTime();
          if (Number.isNaN(ts) || ts < startMs) return false;
        }
        if (endMs !== null && !Number.isNaN(endMs)) {
          const ts = new Date(r.entry_date || r.created_at).getTime();
          if (Number.isNaN(ts) || ts > endMs) return false;
        }
        if (entryType && entryType !== 'ALL' && r.entry_type !== String(entryType).toUpperCase()) {
          return false;
        }
        if (sourceType && sourceType !== 'ALL' && r.source_type !== String(sourceType).toUpperCase()) {
          return false;
        }
        if (category && category !== 'ALL' && r.category.toLowerCase() !== String(category).toLowerCase()) {
          return false;
        }
        if (paymentMode && paymentMode !== 'ALL' && r.payment_mode !== String(paymentMode).toUpperCase()) {
          return false;
        }
        if (search && String(search).trim()) {
          const q = String(search).toLowerCase().trim();
          const match =
            (r.category || '').toLowerCase().includes(q) ||
            (r.description || '').toLowerCase().includes(q) ||
            (r.reference_no || '').toLowerCase().includes(q) ||
            (r.customer_name || '').toLowerCase().includes(q) ||
            (r.created_by_name || '').toLowerCase().includes(q) ||
            (r.payment_mode || '').toLowerCase().includes(q);
          if (!match) return false;
        }
        return true;
      });

      filtered.sort((a, b) => {
        const diff =
          new Date(b.entry_date || b.created_at).getTime() -
          new Date(a.entry_date || a.created_at).getTime();
        if (diff !== 0) return diff;
        return new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime();
      });

      let filteredGot = 0;
      let filteredGive = 0;
      for (const r of filtered) {
        if (r.entry_type === 'GOT') filteredGot += r.amount;
        else filteredGive += r.amount;
      }

      const safePage = Math.max(1, parseInt(page, 10) || 1);
      const safeLimit = Math.min(2000, Math.max(1, parseInt(limit, 10) || 25));
      const total = filtered.length;
      const entries = filtered.slice((safePage - 1) * safeLimit, safePage * safeLimit);

      return {
        entries,
        total,
        page: safePage,
        limit: safeLimit,
        categories: Array.from(categoriesSet).sort(),
        stats: {
          total_got: round2(totalGotAll),
          total_give: round2(totalGiveAll),
          net_balance: round2(totalGotAll - totalGiveAll),
          repair_got: round2(repairGotAll),
          sale_got: round2(saleGotAll),
          manual_got: round2(manualGotAll),
          got_count: gotCountAll,
          give_count: giveCountAll,
        },
        filtered_summary: {
          total_got: round2(filteredGot),
          total_give: round2(filteredGive),
          net_balance: round2(filteredGot - filteredGive),
          count: total,
        },
      };
    },

    findById: async (id, shopId) => {
      if (!id || !shopId) return null;
      await ensureCollection();
      const localDb = getLocalDb();
      let found = (localDb.expense_entries || []).find((e) => e.id === id && e.shop_id === shopId);
      if (!found && isSupabaseConfigured()) {
        try {
          const { data, error } = await getSupabase()
            .from('expense_entries')
            .select('*')
            .eq('id', id)
            .eq('shop_id', shopId)
            .maybeSingle();
          if (!error && data) {
            found = data;
            localDb.expense_entries.unshift(data);
          }
        } catch (_) {}
      }
      return found || null;
    },

    create: async (shopId, data = {}) => {
      await ensureCollection();
      const localDb = getLocalDb();
      const nowIso = new Date().toISOString();

      const record = {
        id: data.id || uuidv4(),
        shop_id: shopId,
        entry_type: String(data.entry_type || 'GIVE').toUpperCase(),
        category: String(data.category || 'Other').trim(),
        amount: round2(data.amount),
        payment_mode: String(data.payment_mode || 'CASH').toUpperCase(),
        description: String(data.description || '').trim(),
        reference_no: String(data.reference_no || '').trim(),
        entry_date: toIsoDateTime(data.entry_date),
        created_by_user_id: data.created_by_user_id || null,
        created_by_name: String(data.created_by_name || 'Staff').trim(),
        created_at: nowIso,
        updated_at: nowIso,
      };

      localDb.expense_entries.unshift(record);
      let supabaseSaved = false;
      if (isSupabaseConfigured()) {
        try {
          const saved = await safeInsert('expense_entries', record);
          supabaseSaved = Boolean(saved);
        } catch (_) {}
      }
      if (!supabaseSaved) {
        await persistFallback();
      }
      return record;
    },

    update: async (id, shopId, updates = {}) => {
      await ensureCollection();
      const localDb = getLocalDb();
      const idx = (localDb.expense_entries || []).findIndex(
        (e) => e.id === id && e.shop_id === shopId
      );
      if (idx === -1) return null;

      const nowIso = new Date().toISOString();
      const cleanUpdates = { ...updates, updated_at: nowIso };
      if (cleanUpdates.amount !== undefined) cleanUpdates.amount = round2(cleanUpdates.amount);
      if (cleanUpdates.entry_type) cleanUpdates.entry_type = String(cleanUpdates.entry_type).toUpperCase();
      if (cleanUpdates.payment_mode) cleanUpdates.payment_mode = String(cleanUpdates.payment_mode).toUpperCase();
      if (cleanUpdates.category) cleanUpdates.category = String(cleanUpdates.category).trim();
      if (cleanUpdates.entry_date) cleanUpdates.entry_date = toIsoDateTime(cleanUpdates.entry_date);

      const updated = { ...localDb.expense_entries[idx], ...cleanUpdates };
      localDb.expense_entries[idx] = updated;

      let supabaseSaved = false;
      if (isSupabaseConfigured()) {
        try {
          const saved = await safeUpdate('expense_entries', id, cleanUpdates);
          supabaseSaved = Boolean(saved);
        } catch (_) {}
      }
      if (!supabaseSaved) {
        await persistFallback();
      }
      return updated;
    },

    delete: async (id, shopId) => {
      await ensureCollection();
      const localDb = getLocalDb();
      const existing = (localDb.expense_entries || []).find(
        (e) => e.id === id && e.shop_id === shopId
      );
      if (!existing) return false;

      localDb.expense_entries = (localDb.expense_entries || []).filter(
        (e) => !(e.id === id && e.shop_id === shopId)
      );

      let supabaseDeleted = false;
      if (isSupabaseConfigured()) {
        try {
          supabaseDeleted = await safeDelete('expense_entries', id, 'id');
        } catch (_) {}
      }
      if (!supabaseDeleted) {
        await persistFallback();
      }
      return true;
    },
  };

  return { expenseEntries };
};
