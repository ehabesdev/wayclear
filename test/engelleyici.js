'use strict';

const net = require('node:net');

const listen = (server) => new Promise((resolve) => { server.listen(0, '127.0.0.1', () => resolve(server.address().port)); });

/**
 * Yerel engelleyici: el sıkışmasında yasaklı adı görünce bağlantıyı keser.
 * İnternet sağlayıcılarındaki sistemlerin bilinen davranışlarını taklit eder.
 *
 *   ilk-parca     yalnızca gelen ilk TCP parçasına bakar
 *   birlestiren   TCP parçalarını birleştirir, ilk TLS kaydını bir bütün okur
 *   her-kayit     bütün TLS kayıtlarını ayrı ayrı okur
 *   sayan         ilk `refuse` bağlantıyı keser, sonrakileri geçirir
 *   uyari         engel değil: bölünmüş kaydı anlamayan sunucu gibi uyarı döner
 *
 * `late`: ilk bağlantıda geçen ileti hedefe bu kadar ms geç ulaşır (bekleten hat).
 * `after`: bağlantı iletide değil, sunucunun ilk yanıtından hemen sonra kesilir.
 */
async function startBlocker({ kind, name, target, silent = false, refuse = Infinity, late = 0, after = false }) {
  const seen = [];
  const sockets = new Set();

  const server = net.createServer((client) => {
    sockets.add(client);
    client.on('error', () => {});
    client.on('close', () => sockets.delete(client));
    let buffer = Buffer.alloc(0);

    const onData = (chunk) => {
      const first = buffer.length === 0;
      buffer = Buffer.concat([buffer, chunk]);
      const verdict = kind === 'sayan'
        ? (seen.length < refuse ? 'kes' : 'gecir')
        : judge(kind, name, buffer, first ? chunk : null);
      if (verdict === 'bekle') return;

      client.removeListener('data', onData);
      seen.push(verdict);
      if (verdict === 'kes' && after) {
        const remote = net.connect(target, '127.0.0.1');
        sockets.add(remote);
        remote.on('error', () => {});
        remote.on('close', () => sockets.delete(remote));
        remote.write(buffer);
        remote.once('data', (answer) => { client.write(answer); setTimeout(() => client.resetAndDestroy(), 60); });
        return;
      }
      if (verdict === 'kes') {
        if (!silent) client.resetAndDestroy();
        return;
      }
      if (verdict === 'uyar') { client.end(Buffer.from('15030300020232', 'hex')); return; }
      const remote = net.connect(target, '127.0.0.1');
      if (late && seen.length === 1) client.pause();
      sockets.add(remote);
      remote.on('error', () => client.destroy());
      remote.on('close', () => { sockets.delete(remote); client.destroy(); });
      client.on('close', () => remote.destroy());
      const pass = () => { remote.write(buffer); client.pipe(remote).pipe(client); };
      if (late && seen.length === 1) setTimeout(pass, late); else pass();
    };
    client.on('data', onData);
  });

  const port = await listen(server);
  return {
    port,
    seen,
    close: () => { for (const socket of sockets) socket.destroy(); server.close(); },
  };
}

function judge(kind, name, buffer, firstChunk) {
  if (kind === 'ilk-parca') return firstChunk.includes(name) ? 'kes' : 'gecir';
  const records = readRecords(buffer);
  if (!records.length) return 'bekle';
  if (kind === 'birlestiren') return records[0].includes(name) ? 'kes' : 'gecir';

  // İletinin tamamı gelene kadar beklenir.
  const needed = 4 + records[0].readUIntBE(1, 3);
  if (records.reduce((sum, record) => sum + record.length, 0) < needed) return 'bekle';
  if (kind === 'her-kayit') return records.some((record) => record.includes(name)) ? 'kes' : 'gecir';
  if (kind === 'uyari') return records.length > 1 ? 'uyar' : 'gecir';
  return 'gecir';
}

/** Tamamı gelmiş kayıtların gövdeleri. */
function readRecords(buffer) {
  const records = [];
  for (let at = 0; at + 5 <= buffer.length;) {
    const end = at + 5 + buffer.readUInt16BE(at + 3);
    if (end > buffer.length) break;
    records.push(buffer.subarray(at + 5, end));
    at = end;
  }
  return records;
}

module.exports = { startBlocker };
