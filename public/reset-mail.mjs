/* Transactional password reset adapter. Secret stays in the server environment. */
export function recoveryAddress(user){
 if(!user)return null;
 if(user.recoveryEmailVerified===true&&typeof user.recoveryEmail==='string'&&/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(user.recoveryEmail))return user.recoveryEmail;
 if(user.profile&&user.profile.kind==='teacher'&&/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(user.username||''))return user.username;
 return null;
}
export async function sendResetMail(env,to,link,send=fetch){
 if(env.MAIL_PROVIDER!=='brevo'||!env.MAIL_API_KEY||!env.MAIL_FROM_EMAIL||!env.MAIL_RESET_ORIGIN)return{accepted:false,reason:'not-configured'};
 const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),8000);
 try{const r=await send('https://api.brevo.com/v3/smtp/email',{method:'POST',headers:{'content-type':'application/json','api-key':env.MAIL_API_KEY},signal:controller.signal,body:JSON.stringify({sender:{name:env.MAIL_FROM_NAME||'OUTR GSS',email:env.MAIL_FROM_EMAIL},replyTo:{name:env.MAIL_FROM_NAME||'OUTR GSS',email:env.MAIL_FROM_EMAIL},to:[{email:to}],subject:'Reset your OUTR GSS password',textContent:'A password reset was requested for your OUTR GSS account.\n\nOpen this link to choose a new password:\n'+link+'\n\nThis link works once and expires in 30 minutes. If you did not request this, ignore this email. Your password has not changed.'})});return{accepted:r.ok,reason:r.ok?'provider-accepted':r.status===429?'provider-rate-limited':'provider-rejected'};}catch{return{accepted:false,reason:'provider-unconfirmed'};}finally{clearTimeout(timer);}
}

export function validRecoveryEmail(value){const email=String(value||'').trim().toLowerCase();return email.length<=254&&/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)?email:null;}
export async function sendVerificationMail(env,to,link,send=fetch){
 if(env.MAIL_PROVIDER!=='brevo'||!env.MAIL_API_KEY||!env.MAIL_FROM_EMAIL)return{accepted:false,reason:'not-configured'};
 const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),8000);
 try{const r=await send('https://api.brevo.com/v3/smtp/email',{method:'POST',headers:{'content-type':'application/json','api-key':env.MAIL_API_KEY},signal:controller.signal,body:JSON.stringify({sender:{name:env.MAIL_FROM_NAME||'OUTR GSS',email:env.MAIL_FROM_EMAIL},replyTo:{name:env.MAIL_FROM_NAME||'OUTR GSS',email:env.MAIL_FROM_EMAIL},to:[{email:to}],subject:'Verify your email for OUTR GSS',textContent:'Confirm this email address for your OUTR GSS account:\n'+link+'\n\nThis link works once and expires in 30 minutes. If you did not request this, ignore this email.'})});return{accepted:r.ok,reason:r.ok?'provider-accepted':r.status===429?'provider-rate-limited':'provider-rejected'};}catch{return{accepted:false,reason:'provider-unconfirmed'};}finally{clearTimeout(timer);}
}
