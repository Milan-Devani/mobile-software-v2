import api from './api';

export const expenseService = {
  getEntries: async (params = {}) => {
    const res = await api.get('/expenses', { params });
    return res.data;
  },

  createEntry: async (payload) => {
    const res = await api.post('/expenses', payload);
    return res;
  },

  updateEntry: async (id, payload) => {
    const res = await api.put(`/expenses/${id}`, payload);
    return res;
  },

  deleteEntry: async (id) => {
    const res = await api.delete(`/expenses/${id}`);
    return res;
  },

  bulkDeleteEntries: async (ids) => {
    const res = await api.post('/expenses/bulk-delete', { ids });
    return res;
  },
};
