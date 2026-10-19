//! ARCH §6.6 / §9.4 "HTTP": the `/v1` API driven with reqwest against a server on a free port, running
//! real fake-engine jobs in the sandbox: Bearer check, 409 / 503, cancel, formats, project drop,
//! a dropped client, and graceful shutdown.

mod common;

use std::sync::Arc;
use std::time::{Duration, Instant};

use common::{Env, main_tex};
use labtex_worker::api::{self, AppState};
use labtex_worker::boot;
use labtex_worker::fake_tex;
use labtex_worker::protocol::{
    DumpCompiler, FormatPolicy, FormatResult, FormatStatus, JobRequest, JobResult, JobStatus,
    WorkerHealth,
};
use reqwest::StatusCode;
use serde_json::Value;
use tokio::sync::oneshot;

const SECRET: &str = "test-secret-0123456789";

struct Server {
    env: Env,
    base: String,
    http: reqwest::Client,
    stop: Option<oneshot::Sender<()>>,
    task: tokio::task::JoinHandle<std::io::Result<()>>,
}

impl Server {
    async fn start(slots: u32, grace: Duration) -> Server {
        let env = Env::fake();
        let health = boot::static_health(&env.ctx, slots).unwrap();
        let state = Arc::new(
            AppState::new(env.ctx.clone(), SECRET.to_owned(), health).with_drain_grace(grace),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let (tx, rx) = oneshot::channel::<()>();
        let task = tokio::spawn(api::serve_on(listener, state, async move {
            let _ = rx.await;
        }));
        Server {
            env,
            base,
            http: reqwest::Client::new(),
            stop: Some(tx),
            task,
        }
    }

    fn url(&self, path: &str) -> String {
        format!("{}{path}", self.base)
    }

    async fn health(&self) -> WorkerHealth {
        self.http
            .get(self.url("/v1/health"))
            .bearer_auth(SECRET)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap()
    }

    fn post_job(
        &self,
        req: &JobRequest,
    ) -> impl std::future::Future<Output = reqwest::Response> + use<> {
        let send = self
            .http
            .post(self.url("/v1/jobs"))
            .bearer_auth(SECRET)
            .json(req)
            .send();
        async move { send.await.unwrap() }
    }

    /// Waits until `/v1/health` reports `busy` running jobs.
    async fn wait_busy(&self, busy: u32) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while self.health().await.busy != busy {
            assert!(Instant::now() < deadline, "busy never reached {busy}");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    fn shutdown(&mut self) {
        if let Some(tx) = self.stop.take() {
            let _ = tx.send(());
        }
    }
}

fn slow_job(env: &Env, project: u64, delay_ms: u64) -> JobRequest {
    let delay = format!("delay={delay_ms}");
    env.job(
        project,
        env.manifest(&[("main.tex", &main_tex(&[delay.as_str()]))]),
    )
}

async fn error_code(resp: reqwest::Response) -> (StatusCode, String) {
    let status = resp.status();
    let body: Value = resp.json().await.unwrap_or(Value::Null);
    (status, body["error"].as_str().unwrap_or("").to_owned())
}

#[tokio::test(flavor = "multi_thread")]
async fn bearer_is_required_and_health_is_valid() {
    require_bwrap!();
    let s = Server::start(2, api::DRAIN_GRACE).await;
    let r = s.http.get(s.url("/v1/health")).send().await.unwrap();
    assert_eq!(r.status(), StatusCode::UNAUTHORIZED);
    let r = s
        .http
        .get(s.url("/v1/health"))
        .bearer_auth("wrong")
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::UNAUTHORIZED);
    let r = s
        .http
        .post(s.url("/v1/jobs"))
        .header("Authorization", format!("Basic {SECRET}"))
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::UNAUTHORIZED);
    // The answer parses with the frozen protocol types (deny_unknown_fields, all fields present).
    let h = s.health().await;
    assert_eq!(h.slots, 2);
    assert_eq!((h.busy, h.format_busy), (0, 0));
    assert_eq!(h.engine_impl.as_str(), "fake-1");
    assert_eq!(h.rc_hash.as_str(), "-");
    assert!(h.work_root_free_mb > 0);
    // Unknown endpoints are 404 (after authentication), bad bodies 400.
    let r = s
        .http
        .get(s.url("/v1/nope"))
        .bearer_auth(SECRET)
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::NOT_FOUND);
    for body in ["not json", "{}", r#"{"protocol":2}"#] {
        let r = s
            .http
            .post(s.url("/v1/jobs"))
            .bearer_auth(SECRET)
            .header("Content-Type", "application/json")
            .body(body)
            .send()
            .await
            .unwrap();
        assert_eq!(
            error_code(r).await,
            (StatusCode::BAD_REQUEST, "bad_request".into())
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_complete_fake_job_over_http() {
    require_bwrap!();
    let s = Server::start(2, api::DRAIN_GRACE).await;
    let manifest = s.env.fixture("fake-directives");
    let digest = fake_tex::digest12(manifest.iter().map(|m| (m.path.as_str(), m.hash.as_str())));
    let req = s.env.job(1, manifest);
    let resp = s.post_job(&req).await;
    assert_eq!(resp.status(), StatusCode::OK);
    let r: JobResult = resp.json().await.unwrap();
    assert_eq!(r.status, JobStatus::Finished, "{r:?}");
    assert!(r.has_pdf);
    assert_eq!(r.job_id, req.job_id);
    let out = s.env.out(&req);
    for a in &r.artifacts {
        assert!(out.join(a.file_name()).is_file(), "{a:?}");
    }
    let pdf = std::fs::read(out.join("output.pdf")).unwrap();
    assert!(pdf.starts_with(b"%PDF-"));
    let text = String::from_utf8_lossy(&pdf);
    assert!(
        text.contains(&format!("(labtex-fake {digest} fast) Tj")),
        "{text}"
    );
    assert!(text.contains("/Count 2"));
    assert!(
        r.timings.total_ms >= 800,
        "delay=800 is honoured: {:?}",
        r.timings
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_second_job_for_the_same_project_is_409() {
    require_bwrap!();
    let s = Server::start(4, api::DRAIN_GRACE).await;
    let first = s.post_job(&slow_job(&s.env, 1, 800));
    let first = tokio::spawn(first);
    s.wait_busy(1).await;
    let (status, code) = error_code(s.post_job(&slow_job(&s.env, 1, 0)).await).await;
    assert_eq!(
        (status, code.as_str()),
        (StatusCode::CONFLICT, "project_busy")
    );
    let r: JobResult = first.await.unwrap().json().await.unwrap();
    assert_eq!(r.status, JobStatus::Finished);
    // Once it is done the project accepts jobs again.
    assert_eq!(
        s.post_job(&slow_job(&s.env, 1, 0)).await.status(),
        StatusCode::OK
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn more_jobs_than_slots_is_503() {
    require_bwrap!();
    let s = Server::start(2, api::DRAIN_GRACE).await;
    let a = tokio::spawn(s.post_job(&slow_job(&s.env, 1, 800)));
    let b = tokio::spawn(s.post_job(&slow_job(&s.env, 2, 800)));
    s.wait_busy(2).await;
    let (status, code) = error_code(s.post_job(&slow_job(&s.env, 3, 0)).await).await;
    assert_eq!(
        (status, code.as_str()),
        (StatusCode::SERVICE_UNAVAILABLE, "busy")
    );
    for h in [a, b] {
        assert_eq!(h.await.unwrap().status(), StatusCode::OK);
    }
    assert_eq!(s.health().await.busy, 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn cancel_ends_a_running_job_and_unknown_jobs_are_fine() {
    require_bwrap!();
    let s = Server::start(2, api::DRAIN_GRACE).await;
    let req = slow_job(&s.env, 1, 20_000);
    let t = Instant::now();
    let job = tokio::spawn(s.post_job(&req));
    s.wait_busy(1).await;
    let r = s
        .http
        .post(s.url(&format!("/v1/jobs/{}/cancel", req.job_id)))
        .bearer_auth(SECRET)
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::NO_CONTENT);
    let r: JobResult = job.await.unwrap().json().await.unwrap();
    assert_eq!(r.status, JobStatus::Cancelled);
    assert!(t.elapsed() < Duration::from_secs(5), "{:?}", t.elapsed());
    let r = s
        .http
        .post(s.url("/v1/jobs/zzzzzzzz-0000/cancel"))
        .bearer_auth(SECRET)
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::NO_CONTENT);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_client_that_goes_away_cancels_its_job() {
    require_bwrap!();
    let s = Server::start(2, api::DRAIN_GRACE).await;
    let req = slow_job(&s.env, 1, 20_000);
    let impatient = reqwest::Client::builder()
        .timeout(Duration::from_millis(500))
        .build()
        .unwrap();
    let r = impatient
        .post(s.url("/v1/jobs"))
        .bearer_auth(SECRET)
        .json(&req)
        .send()
        .await;
    assert!(r.is_err(), "the client gave up");
    // The job is killed and its slot released well before the 20 s delay.
    s.wait_busy(0).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn formats_dump_cancel_and_one_at_a_time() {
    require_bwrap!();
    let s = Server::start(4, api::DRAIN_GRACE).await;
    let mut req = s.env.job(
        1,
        s.env.manifest(&[("main.tex", &main_tex(&["delay=700"]))]),
    );
    req.format_policy = FormatPolicy::Use;
    let r: JobResult = s.post_job(&req).await.json().await.unwrap();
    let key = r.format.key.expect("missing → key");
    let freq = s.env.format_request(1, &key, DumpCompiler::Pdflatex);
    let post_format = |f| {
        s.http
            .post(s.url("/v1/formats"))
            .bearer_auth(SECRET)
            .json(f)
            .send()
    };
    let first = tokio::spawn(post_format(&freq));
    let deadline = Instant::now() + Duration::from_secs(5);
    while s.health().await.format_busy != 1 {
        assert!(Instant::now() < deadline);
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    // At most one dump per worker.
    let mut other = s.env.format_request(2, &key, DumpCompiler::Pdflatex);
    other.project_id = std::num::NonZeroU64::new(2).unwrap();
    let (status, code) = error_code(post_format(&other).await.unwrap()).await;
    assert_eq!(
        (status, code.as_str()),
        (StatusCode::SERVICE_UNAVAILABLE, "busy")
    );
    let f: FormatResult = first.await.unwrap().unwrap().json().await.unwrap();
    assert_eq!(f.status, FormatStatus::Ok, "{f:?}");

    // A dump cancelled mid-way caches nothing and answers 'failed'.
    let mut req2 = s.env.job(
        3,
        s.env.manifest(&[("main.tex", &main_tex(&["delay=5000"]))]),
    );
    req2.format_policy = FormatPolicy::Use;
    req2.limits.timeout_ms = 20_000;
    let key2 = s
        .post_job(&req2)
        .await
        .json::<JobResult>()
        .await
        .unwrap()
        .format
        .key
        .unwrap();
    let freq2 = s.env.format_request(3, &key2, DumpCompiler::Pdflatex);
    let dump = tokio::spawn(post_format(&freq2));
    tokio::time::sleep(Duration::from_millis(300)).await;
    let r = s
        .http
        .post(s.url("/v1/formats/3/cancel"))
        .bearer_auth(SECRET)
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::NO_CONTENT);
    let f: FormatResult = dump.await.unwrap().unwrap().json().await.unwrap();
    assert_eq!(f.status, FormatStatus::Failed);
    assert!(f.duration_ms < 4000, "{f:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn delete_project_drops_the_warm_directory() {
    require_bwrap!();
    let s = Server::start(2, api::DRAIN_GRACE).await;
    let r = s.post_job(&slow_job(&s.env, 7, 0)).await;
    assert_eq!(r.status(), StatusCode::OK);
    let dir = s.env.project_dir(7);
    assert!(dir.is_dir());
    let r = s
        .http
        .delete(s.url("/v1/projects/7"))
        .bearer_auth(SECRET)
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::NO_CONTENT);
    assert!(!dir.exists());
    let r = s
        .http
        .delete(s.url("/v1/projects/0"))
        .bearer_auth(SECRET)
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::BAD_REQUEST);

    // Dropped while a job runs: the directory goes once the job is over.
    let job = tokio::spawn(s.post_job(&slow_job(&s.env, 8, 600)));
    s.wait_busy(1).await;
    let r = s
        .http
        .delete(s.url("/v1/projects/8"))
        .bearer_auth(SECRET)
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::NO_CONTENT);
    let r: JobResult = job.await.unwrap().json().await.unwrap();
    assert_eq!(r.status, JobStatus::Finished);
    assert!(!s.env.project_dir(8).exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn shutdown_refuses_new_jobs_and_lets_running_ones_finish() {
    require_bwrap!();
    let mut s = Server::start(2, Duration::from_secs(10)).await;
    let running = tokio::spawn(s.post_job(&slow_job(&s.env, 1, 800)));
    s.wait_busy(1).await;
    s.shutdown();
    tokio::time::sleep(Duration::from_millis(100)).await;
    let (status, code) = error_code(s.post_job(&slow_job(&s.env, 2, 0)).await).await;
    assert_eq!(
        (status, code.as_str()),
        (StatusCode::SERVICE_UNAVAILABLE, "shutting_down")
    );
    let r: JobResult = running.await.unwrap().json().await.unwrap();
    assert_eq!(
        r.status,
        JobStatus::Finished,
        "the running job had time to finish"
    );
    tokio::time::timeout(Duration::from_secs(5), s.task)
        .await
        .expect("the server stops once idle")
        .unwrap()
        .unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn shutdown_kills_jobs_still_running_after_the_grace_period() {
    require_bwrap!();
    let mut s = Server::start(2, Duration::from_millis(300)).await;
    let running = tokio::spawn(s.post_job(&slow_job(&s.env, 1, 30_000)));
    s.wait_busy(1).await;
    let t = Instant::now();
    s.shutdown();
    let r: JobResult = running.await.unwrap().json().await.unwrap();
    assert_eq!(r.status, JobStatus::Cancelled);
    tokio::time::timeout(Duration::from_secs(5), s.task)
        .await
        .expect("the server stops")
        .unwrap()
        .unwrap();
    assert!(t.elapsed() < Duration::from_secs(4), "{:?}", t.elapsed());
}
