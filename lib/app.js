import { issueCsrfToken, verifyCsrfToken, requireSession, authError } from './auth.js';
import * as actions from './actions.js';

function publicErrorMessage(error) {
  const message = error && error.message ? String(error.message) : 'Terjadi kesalahan saat memproses permintaan.';
  return message.slice(0, 300);
}

/**
 * Dispatcher aksi — kontrak sama dengan doPost Code.gs.
 * Body permintaan: { action, payload, csrfToken?, sessionToken? }.
 * Balasan: { ok: true, data } atau { ok: false, error, code? }, selalu ada csrfToken.
 */
export async function handleAction(action, payload, meta) {
  const options = meta || {};
  const name = String(action || '');
  const body = payload && typeof payload === 'object' ? payload : {};
  let nextToken = '';
  let response;

  try {
    if (name !== 'bootstrap' && !verifyCsrfToken(options.csrfToken)) {
      throw new Error('Sesi aplikasi kedaluwarsa. Silakan coba lagi.');
    }
    nextToken = issueCsrfToken();

    if (name === 'bootstrap') {
      return { ok: true, kind: 'bootstrap', csrfToken: nextToken };
    }
    if (name === 'loginRunner') {
      response = { ok: true, data: await actions.loginRunner(body) };
    } else if (name === 'loginPic') {
      response = { ok: true, data: await actions.loginPic(body) };
    } else if (!name) {
      throw new Error('Permintaan aplikasi tidak dikenal.');
    } else {
      const session = await requireSession(options.sessionToken || body.sessionToken || '');
      const handlers = {
        getDashboard: actions.getDashboardAction,
        getCot: actions.getCotAction,
        syncCot: actions.syncCotAction,
        setChecklist: actions.setChecklist,
        startWork: actions.startWork,
        pauseWork: actions.pauseWork,
        completeWork: actions.completeWork,
        failWork: actions.failWork,
        reopenWork: actions.reopenWork,
        getWorkHistory: actions.getWorkHistory,
        importCsv: actions.importCsv,
        getStagingTasks: actions.getStagingTasks,
        assignTasks: actions.assignTasks,
        assignStagingTasks: actions.assignStagingTasks,
        autoAssignStaging: actions.autoAssignStaging,
        unassignTask: actions.unassignTask,
        handoverTask: actions.handoverTask,
        getEvidence: actions.getEvidence,
        getEvidencePhoto: actions.getEvidencePhoto,
        savePetugas: actions.savePetugas,
        deletePetugas: actions.deletePetugas,
        clearDoneChecklist: actions.clearDoneChecklist,
        clearImportedOrders: actions.clearImportedOrders,
        clearHistory: actions.clearHistory
      };
      const handler = handlers[name];
      if (!handler) throw new Error('Permintaan aplikasi tidak dikenal.');
      response = { ok: true, data: await handler(body, session) };
    }
  } catch (error) {
    // Catat hanya gangguan teknis (punya kode sistem) atau error tanpa pesan; kesalahan validasi biasa tidak perlu log.
    if (!error || !error.message || error.code) {
      console.error('[aksi ' + name + ']', error && error.stack ? error.stack : error);
    }
    if (!nextToken) {
      try { nextToken = issueCsrfToken(); } catch (tokenError) { nextToken = ''; }
    }
    response = { ok: false, error: publicErrorMessage(error) };
    if (error && error.authCode) response.code = error.authCode;
  }

  response.csrfToken = nextToken;
  return response;
}

export { authError };
