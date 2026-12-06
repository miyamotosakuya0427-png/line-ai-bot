"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const crypto=require("node:crypto");
const {createPkceLoginRequest,validateOidcCallback,createOwnerOidcVerifier}=require("./owner-oidc");

const now=Date.parse("2026-11-26T12:00:00.000Z");
const {privateKey,publicKey}=crypto.generateKeyPairSync("rsa",{modulusLength:2048});
const jwk={...publicKey.export({format:"jwk"}),kid:"mock-key-1",alg:"RS256",use:"sig"};
function token(claimOverrides={},headerOverrides={},signingKey=privateKey){
 const header=Buffer.from(JSON.stringify({alg:"RS256",kid:"mock-key-1",typ:"JWT",...headerOverrides})).toString("base64url");
 const claims=Buffer.from(JSON.stringify({iss:"https://mock-idp.example/",aud:"one-jarvis-test-client",sub:"owner-subject-1",iat:Math.floor(now/1000)-30,nbf:Math.floor(now/1000)-30,exp:Math.floor(now/1000)+600,nonce:"nonce-expected",groups:["one-jarvis-owners"],...claimOverrides})).toString("base64url");
 const input=header+"."+claims;
 return input+"."+crypto.sign("RSA-SHA256",Buffer.from(input),signingKey).toString("base64url");
}
function verifier({resolveJwks=async()=>({keys:[jwk]})}={}){
 const raw=createOwnerOidcVerifier({issuer:"https://mock-idp.example/",audience:"one-jarvis-test-client",ownerGroup:"one-jarvis-owners",groupClaim:"groups",jwksUri:"https://mock-idp.example/.well-known/jwks.json",resolveJwks,clock:()=>now,allowedAlgorithms:["RS256"]});
 return {...raw,verify:(jwt,options={})=>raw.verify(jwt,{requestId:"test-request",...options})};
}

test("Owner OIDC verifies signed Mock IdP JWT and returns only verified issuer and subject",async()=>{
 const identity=await verifier().verify(token(),{expectedNonce:"nonce-expected",requestId:"request-123"});
 assert.deepEqual(identity,{issuer:"https://mock-idp.example/",subject:"owner-subject-1",requestId:"request-123"});
 assert.equal(Object.hasOwn(identity,"token"),false);
});

test("Owner OIDC rejects forged signatures, issuer, audience, expiry, not-before, nonce and Owner group",async()=>{
 const check=verifier();
 await assert.rejects(check.verify(token(),{expectedNonce:"wrong"}),/nonce mismatch/);
 await assert.rejects(check.verify(token({iss:"https://attacker.example/"}),{expectedNonce:"nonce-expected"}),/issuer or audience mismatch/);
 await assert.rejects(check.verify(token({aud:"other-client"}),{expectedNonce:"nonce-expected"}),/issuer or audience mismatch/);
 await assert.rejects(check.verify(token({exp:Math.floor(now/1000)-600}),{expectedNonce:"nonce-expected"}),/time claims/);
 await assert.rejects(check.verify(token({nbf:Math.floor(now/1000)+900}),{expectedNonce:"nonce-expected"}),/time claims/);
 await assert.rejects(check.verify(token({groups:["not-owner"]}),{expectedNonce:"nonce-expected"}),/group authorization denied/);
 const parts=token().split(".");parts[1]=Buffer.from(JSON.stringify({sub:"attacker"})).toString("base64url");
 await assert.rejects(check.verify(parts.join("."),{expectedNonce:"nonce-expected"}),/signature verification failed/);
});

test("Owner OIDC fails closed on unavailable or ambiguous JWKS keys",async()=>{
 await assert.rejects(verifier({resolveJwks:async()=>{throw new Error("network failure");}}).verify(token(),{expectedNonce:"nonce-expected"}),/JWKS unavailable/);
 await assert.rejects(verifier({resolveJwks:async()=>({keys:[jwk,{...jwk}]})}).verify(token(),{expectedNonce:"nonce-expected"}),/unavailable or ambiguous/);
});

test("Owner OIDC rejects unapproved signing algorithms",async()=>{
 await assert.rejects(verifier().verify(token({}, {alg:"none"}),{expectedNonce:"nonce-expected"}),/algorithm or key ID/);
 assert.throws(()=>createOwnerOidcVerifier({issuer:"https://mock-idp.example/",audience:"client",ownerGroup:"owners",jwksUri:"https://mock-idp.example/jwks",resolveJwks:async()=>({keys:[jwk]}),allowedAlgorithms:["HS256"]}),/algorithm allowlist/);
});

test("OIDC login request uses PKCE S256, state and nonce; callback validates both",()=>{
 const login=createPkceLoginRequest({authorizationEndpoint:"https://mock-idp.example/authorize",clientId:"client",redirectUri:"https://jarvis.example/callback"});
 const url=new URL(login.authorizationUrl);
 assert.equal(url.searchParams.get("code_challenge_method"),"S256");
 assert.equal(url.searchParams.get("code_challenge"),login.codeChallenge);
 assert.equal(login.codeChallenge,crypto.createHash("sha256").update(login.codeVerifier).digest("base64url"));
 assert.equal(url.searchParams.get("state"),login.state);
 assert.equal(url.searchParams.get("nonce"),login.nonce);
 assert.deepEqual(validateOidcCallback({state:login.state,expectedState:login.state,nonce:login.nonce,expectedNonce:login.nonce,code:"mock-auth-code"}),{code:"mock-auth-code"});
 assert.throws(()=>validateOidcCallback({state:"wrong",expectedState:login.state,nonce:login.nonce,expectedNonce:login.nonce,code:"mock-auth-code"}),/callback state/);
});

test("Owner OIDC refreshes JWKS once when a signing key rotates",async()=>{
 const rotated=crypto.generateKeyPairSync("rsa",{modulusLength:2048});
 const rotatedJwk={...rotated.publicKey.export({format:"jwk"}),kid:"mock-key-2",alg:"RS256",use:"sig"};
 let calls=0;
 const check=createOwnerOidcVerifier({issuer:"https://mock-idp.example/",audience:"one-jarvis-test-client",ownerGroup:"one-jarvis-owners",jwksUri:"https://mock-idp.example/.well-known/jwks.json",clock:()=>now,allowedAlgorithms:["RS256"],resolveJwks:async({forceRefresh})=>{calls++;return{keys:forceRefresh?[rotatedJwk]:[jwk]};}});
 const rotatedToken=token({}, {kid:"mock-key-2"},rotated.privateKey);
 const identity=await check.verify(rotatedToken,{expectedNonce:"nonce-expected",requestId:"rotation-request"});
 assert.equal(identity.subject,"owner-subject-1");
 assert.equal(calls,2,"unknown kid forces exactly one JWKS refresh");
});


test("Owner OIDC rejects JWKS keys without signature-only public-key use",async()=>{
 const badKeys=[
  {...jwk,use:"enc"},
  {...jwk,key_ops:["sign"]},
  {...jwk,d:"private-material"}
 ];
 for(const bad of badKeys){
  const check=verifier({resolveJwks:async()=>({keys:[bad]})});
  await assert.rejects(check.verify(token(),{expectedNonce:"nonce-expected"}),/signing key is unavailable or ambiguous/);
 }
});

test("Owner OIDC bounds JWKS response size and rejects unsafe endpoint URL components",async()=>{
 const check=createOwnerOidcVerifier({
  issuer:"https://mock-idp.example/",audience:"client",ownerGroup:"owners",
  jwksUri:"https://mock-idp.example/jwks",resolveJwks:async()=>({keys:[jwk],padding:"x".repeat(70000)})
 });
 await assert.rejects(check.verify(token(),{expectedNonce:"nonce-expected",requestId:"size-request"}),/JWKS response is invalid/);
 assert.throws(()=>createOwnerOidcVerifier({
  issuer:"https://user:pass@mock-idp.example/",audience:"client",ownerGroup:"owners",
  jwksUri:"https://mock-idp.example/jwks",resolveJwks:async()=>({keys:[jwk]})
 }),/configuration is incomplete or unsafe/);
 assert.throws(()=>createPkceLoginRequest({
  authorizationEndpoint:"https://mock-idp.example/authorize#fragment",clientId:"client",
  redirectUri:"https://jarvis.example/callback"
 }),/Invalid OIDC authorization configuration/);
});

test("OIDC verifier requires request_id and brands only identities it issued",async()=>{
 const check=verifier();
 const raw=createOwnerOidcVerifier({issuer:"https://mock-idp.example/",audience:"one-jarvis-test-client",ownerGroup:"one-jarvis-owners",groupClaim:"groups",jwksUri:"https://mock-idp.example/.well-known/jwks.json",resolveJwks:async()=>({keys:[jwk]}),clock:()=>now,allowedAlgorithms:["RS256"]});
 await assert.rejects(raw.verify(token(),{expectedNonce:"nonce-expected"}),/request ID is required/);
 const identity=await check.verify(token(),{expectedNonce:"nonce-expected",requestId:"request-123"});
 assert.equal(check.isVerifiedIdentity(identity),true);
 assert.equal(check.isVerifiedIdentity({...identity}),false);
});
