const { create } = require('./host');
(async () => {
  const h = await create({ exportCrypto: true });
  console.log(await h.run(`local C = AzNet.Crypto
    local priv, pub, kid = C.GenerateKeyPair("x")
    local sig = C.Sign(priv, pub, "hello")
    local t0 = os.clock(); local ok; for i=1,10 do ok = C.Verify(pub, "hello", sig) end
    return tostring(ok) .. " " .. kid .. " verify ms " .. ((os.clock()-t0)*100) .. " " .. tostring(C.__int.powG ~= nil) .. " " .. _VERSION .. " bit=" .. tostring(bit)`));
})();
