// The outside check: run by GitHub (.github/workflows/uptime.yml), so it also
// tells when Cloudflare or the Worker itself is down. A problem becomes one
// issue assigned to the owner, which GitHub sends by e-mail; it is closed when
// the site is well again.
//
// Only the front page and /health are asked. A board would count as use and
// keep Bane NOR's whole SIRI ET being fetched day and night.
import { pathToFileURL } from 'node:url';

export const TITLE='Togoversikt.no har problemer';
const SITE='https://togoversikt.no';

export async function siteProblems(fetcher=fetch) {
  const get=path=>fetcher(`${SITE}${path}`,{signal:AbortSignal.timeout(20000),headers:{'User-Agent':'Togoversikt-driftssjekk/1.0','Cache-Control':'no-cache'}});
  const problems=[];
  try {
    const page=await get('/');
    if(!page.ok) problems.push(`Forsiden svarte ${page.status}`);
    else if(!(await page.text()).includes('id="station-search"')) problems.push('Forsiden mangler søkefeltet');
  } catch(error) { problems.push(`Forsiden svarer ikke: ${error.message}`); }
  try {
    const health=await get('/health');
    const body=await health.json().catch(()=>null);
    if(body?.problems?.length) problems.push(...body.problems.map(String));
    else if(!health.ok) problems.push(`/health svarte ${health.status}`);
  } catch(error) { problems.push(`/health svarer ikke: ${error.message}`); }
  return problems;
}

export async function reportProblems(problems, {repository, token, fetcher=fetch}) {
  const api=async(path,method='GET',body)=>{
    const response=await fetcher(`https://api.github.com/repos/${repository}${path}`,{method,signal:AbortSignal.timeout(20000),
      headers:{Authorization:`Bearer ${token}`,Accept:'application/vnd.github+json','User-Agent':'togoversikt-driftssjekk'},...(body?{body:JSON.stringify(body)}:{})});
    if(!response.ok) throw new Error(`GitHub svarte ${response.status} på ${method} ${path}`);
    return response.json();
  };
  // Only an issue this check made itself: anyone can write one with the same title.
  const open=(await api('/issues?state=open&creator=github-actions[bot]&per_page=100')).find(issue=>issue.title===TITLE);
  if(problems.length && !open) {
    await api('/issues','POST',{title:TITLE,assignees:[repository.split('/')[0]],
      body:`${problems.map(problem=>`- ${problem}`).join('\n')}\n\nStatus nå: ${SITE}/health\n\nSaken lukkes av seg selv når alt er i orden.`});
    return 'opened';
  }
  if(!problems.length && open) {
    await api(`/issues/${open.number}/comments`,'POST',{body:'Alt er i orden igjen.'});
    await api(`/issues/${open.number}`,'PATCH',{state:'closed'});
    return 'closed';
  }
  return 'unchanged';
}

if(import.meta.url===pathToFileURL(process.argv[1] || '').href) {
  let problems=[];
  // Three tries over a minute and a half: a new version or one slow answer is no outage.
  for(let attempt=0;attempt<3;attempt++) {
    if(attempt) await new Promise(resolve=>setTimeout(resolve,45000));
    problems=await siteProblems();
    if(!problems.length) break;
  }
  console.log(problems.length ? problems.join('\n') : 'Alt i orden');
  const {GITHUB_REPOSITORY:repository,GITHUB_TOKEN:token}=process.env;
  if(repository && token) console.log(await reportProblems(problems,{repository,token}));
}
