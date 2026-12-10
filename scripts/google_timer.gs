/**
 * 에스파워 TMS 구글 타이머
 * 10분마다 GitHub에 "수집 실행" 신호를 보냅니다. PC가 꺼져 있어도 구글 서버에서 돕니다.
 *
 * 처음 한 번만: [프로젝트 설정 → 스크립트 속성]에 GITHUB_TOKEN 을 넣고 start 를 실행합니다.
 * 멈출 때: stop 을 실행합니다.
 * 토큰을 이 코드 안에 직접 적지 마세요.
 */
const DISPATCH_URL = 'https://api.github.com/repos/yuhahohoho/spower-tms/actions/workflows/update-pages.yml/dispatches';

/** 타이머 켜기 (여러 번 실행해도 타이머는 하나만 남습니다) */
function start() {
  collectNow();   // 신호가 실제로 가는지 먼저 확인하고, 실패하면 여기서 멈춤
  stop();
  ScriptApp.newTrigger('collectNow').timeBased().everyMinutes(10).create();
  console.log('완료: 10분마다 수집 신호를 보냅니다.');
}

/** 타이머 끄기 */
function stop() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'collectNow')
    .forEach(t => ScriptApp.deleteTrigger(t));
}

/** GitHub에 수집 신호 보내기 */
function collectNow() {
  const token = (PropertiesService.getScriptProperties().getProperty('GITHUB_TOKEN') || '').trim();
  if (!token) throw new Error('스크립트 속성에 GITHUB_TOKEN 이 없습니다.');

  const res = UrlFetchApp.fetch(DISPATCH_URL, {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json' },
    payload: JSON.stringify({ ref: 'main', inputs: { timer: 'true' } }),
    muteHttpExceptions: true,
  });

  const code = res.getResponseCode();
  if (code >= 200 && code < 300) return;
  const hint = {
    401: '토큰이 틀렸거나 만료되었습니다.' + (/^github_pat_\w{82}$/.test(token) ? '' :
      ' 저장된 값이 토큰 모양이 아닙니다 (지금 ' + token.length + '자, 정상은 github_pat_ 로 시작하는 93자).'),
    403: '토큰에 spower-tms 저장소의 Actions 쓰기(Read and write) 권한이 없습니다.',
    404: '토큰에서 spower-tms 저장소를 선택하지 않았습니다.',
  }[code] || res.getContentText().slice(0, 200);
  throw new Error('GitHub 응답 ' + code + ': ' + hint);
}
