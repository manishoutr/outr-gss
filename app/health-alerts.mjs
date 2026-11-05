// Observed signals only. An alert is not a diagnosis or a delivery notification.
export function healthAlerts({now,lat,backup,errors}){
 const alerts=[];const recent=(lat?.recentWindow||[]).filter(r=>Number.isFinite(r.at)&&r.at<=now&&r.at>=now-300000);const failures=recent.filter(r=>r.s>=500).length;
 if(recent.length>=10&&failures/recent.length>=.1)alerts.push({kind:'server-errors',level:'warning',message:failures+' of '+recent.length+' measured requests returned 5xx in the last 5 minutes (sample capped at 300).'});
 const times=recent.filter(r=>Number.isFinite(r.ms)).map(r=>r.ms).sort((a,b)=>a-b);const p95=times.length?times[Math.min(times.length-1,Math.floor(times.length*.95))]:null;
 if(times.length>=20&&p95>1500)alerts.push({kind:'latency',level:'warning',message:'Measured p95 '+p95+'ms exceeds 1500ms across '+times.length+' requests in the last 5 minutes.'});
 if(!backup)alerts.push({kind:'backup-missing',level:'warning',message:'No stored backup is recorded.'});
 else if(String(backup.kind||'').toLowerCase().includes('fail')||!Number.isFinite(backup.bytes)||backup.bytes<=0)alerts.push({kind:'backup-failed',level:'warning',message:'Latest backup record is marked failed or has no stored data. Check system errors and create a verified backup.'});
 else if(!Number.isFinite(backup.created_at)||now-backup.created_at>93600000)alerts.push({kind:'backup-old',level:'warning',message:'Latest stored backup is older than 26 hours or has no readable date. Check scheduled backups.'});
 if(errors?.length)alerts.push({kind:'captured-errors',level:'warning',message:errors.length+' captured system error record(s) need review. They can include old unresolved records.'});
 return{alerts,window_minutes:5,sample_count:recent.length,scope:'On-screen checks when this page is loaded. Not background monitoring, automatic delivery, CPU/memory measurement, or proof the system is healthy when no alert is shown.'};
}
