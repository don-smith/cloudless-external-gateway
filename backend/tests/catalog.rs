//! Verifies: TEAM.SYS.PKG-R03, R13, R19. Bounded discovery through typed UI and SDK v3.
use cloudless_package_sdk::{
    BackendError,
    testing::{HarnessBuilder, ScriptedCapability},
};
use http_support::backend_environment;
use http_support::membership_support;
use serde_json::{Value, json};
fn row(n: usize) -> Value {
    json!({"contract":format!("dev.test.contract{n:03}"),"major":1,"minor":0,"description":"Read","available":true,"enabled":false,"enabledMajor":null,"metadataSha256":"b".repeat(64),"provider":{"identity":"dev.test.provider","version":"1.0.0","displayName":"Unknown","description":null},"guideEligibility":"missing","routeRevision":"a".repeat(64)})
}
#[tokio::test]
async fn one_ui_request_reads_one_bounded_host_page_and_never_enables_it() {
    let script = ScriptedCapability::new().calls(|method, payload| {
        assert_eq!(method, "available");
        assert_eq!(payload["access"], "person");
        if payload.get("cursor").is_none() {
            Ok(json!({"contracts":(0..32).map(row).collect::<Vec<_>>(),"nextCursor":"next-page"}))
        } else {
            assert_eq!(payload["cursor"], "next-page");
            Ok(json!({"contracts":[row(32)]}))
        }
    });
    let dir = tempfile::tempdir().unwrap();
    let mut h = HarnessBuilder::new(backend_environment::router().into_backend())
        .data_directory(dir.path().canonicalize().unwrap())
        .installation(&"b".repeat(64), "Local")
        .capability("cloudless.membership", membership_support::present())
        .capability_version("cloudless.package-ports", script.clone(), 3, 0)
        .start()
        .await;
    h.activate().await.unwrap();
    let first = h
        .request("external-gateway.catalog.page", json!({}))
        .await
        .unwrap();
    assert_eq!(first["contracts"].as_array().unwrap().len(), 32);
    assert_eq!(first["nextCursor"], "next-page");
    assert_eq!(script.recorded_calls().len(), 1);
    let second = h
        .request(
            "external-gateway.catalog.page",
            json!({"cursor":first["nextCursor"]}),
        )
        .await
        .unwrap();
    assert_eq!(second["contracts"].as_array().unwrap().len(), 1);
    assert_eq!(second["nextCursor"], Value::Null);
    assert_eq!(script.recorded_calls().len(), 2);
    let refused=h.request("external-gateway.tool.set",json!({"contract":"dev.test.contract000","major":1,"provider":"dev.test.provider","port":"read.item","fingerprint":"c".repeat(64),"enabled":true})).await.unwrap_err();
    assert_eq!(refused.code(), "external_gateway.forbidden");
    h.shutdown().await.unwrap();
}
#[tokio::test]
async fn catalog_churn_restarts_once_then_refuses_without_dispatch() {
    let script = ScriptedCapability::new().calls(|method, _| {
        assert_eq!(method, "available");
        Err(BackendError::new("port_catalog_changed", false, json!({})))
    });
    let dir = tempfile::tempdir().unwrap();
    let mut h = HarnessBuilder::new(backend_environment::router().into_backend())
        .data_directory(dir.path().canonicalize().unwrap())
        .installation(&"b".repeat(64), "Local")
        .capability("cloudless.membership", membership_support::present())
        .capability_version("cloudless.package-ports", script.clone(), 3, 0)
        .start()
        .await;
    h.activate().await.unwrap();
    assert_eq!(
        h.request(
            "external-gateway.catalog.page",
            json!({"contract":"dev.test.reads"})
        )
        .await
        .unwrap_err()
        .code(),
        "port_catalog_changed"
    );
    assert_eq!(script.recorded_calls().len(), 2);
    h.shutdown().await.unwrap();
}
mod http_support;
#[tokio::test]
async fn conversations_contract_and_provider_identities_support_exact_explicit_selection() {
    for contract_identity in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let mut provider = http_support::Provider::new();
        let contract = if contract_identity {
            "team.cloudless.conversations"
        } else {
            "dev.test.reads"
        };
        provider.document["contracts"][0]["identity"] = contract.into();
        if !contract_identity {
            provider.provider = "team.cloudless.conversations".into();
        }
        let identity = provider.provider.clone();
        let p = std::sync::Arc::new(std::sync::Mutex::new(provider));
        let mut h = http_support::start(p.clone(), dir.path()).await;
        let (port, bearer) = http_support::enable(&mut h).await;
        let body = json!({"contract":contract,"major":1,"port":"read.item","request":{}});
        assert_eq!(http_support::post(port, &bearer, body.clone()).await.0, 403);
        let page = h
            .request("external-gateway.catalog.page", json!({}))
            .await
            .unwrap();
        assert!(page["contracts"][0].get("excluded").is_none());
        let tools = h
            .request(
                "external-gateway.catalog.page",
                json!({"contract":contract}),
            )
            .await
            .unwrap();
        for tool in tools["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|t| t["port"] != "runtime.guide")
        {
            assert_eq!(tool["eligible"], true);
            h.request("external-gateway.tool.set",json!({"contract":contract,"major":1,"provider":identity,"port":tool["port"],"fingerprint":tool["fingerprint"],"enabled":true})).await.unwrap();
        }
        assert_eq!(http_support::post(port, &bearer, body).await.0, 200);
        h.shutdown().await.unwrap();
    }
}
#[tokio::test]
async fn oversized_summary_page_is_refused_not_truncated() {
    let script = ScriptedCapability::new()
        .calls(|_, _| Ok(json!({"contracts":(0..33).map(row).collect::<Vec<_>>()})));
    let dir = tempfile::tempdir().unwrap();
    let mut h = HarnessBuilder::new(backend_environment::router().into_backend())
        .data_directory(dir.path().canonicalize().unwrap())
        .installation(&"b".repeat(64), "Local")
        .capability("cloudless.membership", membership_support::present())
        .capability_version("cloudless.package-ports", script, 3, 0)
        .start()
        .await;
    h.activate().await.unwrap();
    assert_eq!(
        h.request("external-gateway.catalog.page", json!({}))
            .await
            .unwrap_err()
            .code(),
        "package.invalid_capability_response"
    );
    h.shutdown().await.unwrap();
}
/// Verifies: package-port-coverage toggle-all. One request selects or clears many tools, and a
/// single refused entry leaves every choice as it was.
#[tokio::test]
async fn tools_set_applies_every_change_or_none() {
    let dir = tempfile::tempdir().unwrap();
    let provider = http_support::Provider::new();
    let contract = provider.document["contracts"][0]["identity"]
        .as_str()
        .unwrap()
        .to_owned();
    let identity = provider.provider.clone();
    let p = std::sync::Arc::new(std::sync::Mutex::new(provider));
    let mut h = http_support::start(p.clone(), dir.path()).await;
    let (port, bearer) = http_support::enable(&mut h).await;
    let body = json!({"contract":contract,"major":1,"port":"read.item","request":{}});
    let tools = h
        .request(
            "external-gateway.catalog.page",
            json!({"contract":contract}),
        )
        .await
        .unwrap();
    let change = |tool: &Value, enabled: bool| json!({"contract":contract,"major":1,"provider":identity,"port":tool["port"],"fingerprint":tool["fingerprint"],"enabled":enabled});
    let eligible: Vec<Value> = tools["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|t| t["eligible"] == true)
        .cloned()
        .collect();
    assert!(!eligible.is_empty());
    let selected = |page: &Value| {
        page["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|t| t["selected"] == true)
            .count()
    };

    // A stale fingerprint beside valid changes is refused, and nothing is selected.
    let mut changes: Vec<Value> = eligible.iter().map(|t| change(t, true)).collect();
    let mut stale = change(&eligible[0], true);
    stale["port"] = json!("missing.port");
    changes.push(stale);
    h.request("external-gateway.tools.set", json!({ "changes": changes }))
        .await
        .unwrap_err();
    let page = h
        .request(
            "external-gateway.catalog.page",
            json!({"contract":contract}),
        )
        .await
        .unwrap();
    assert_eq!(selected(&page), 0);
    assert_eq!(http_support::post(port, &bearer, body.clone()).await.0, 403);

    // The guide is never chosen directly, and a repeated entry is refused.
    let guide = json!({"port":"runtime.guide","fingerprint":"a".repeat(64)});
    for changes in [
        vec![change(&guide, true)],
        vec![change(&eligible[0], true), change(&eligible[0], true)],
    ] {
        h.request("external-gateway.tools.set", json!({ "changes": changes }))
            .await
            .unwrap_err();
    }

    // Turning all on selects every eligible tool in one request.
    let changes: Vec<Value> = eligible.iter().map(|t| change(t, true)).collect();
    h.request("external-gateway.tools.set", json!({ "changes": changes }))
        .await
        .unwrap();
    let page = h
        .request(
            "external-gateway.catalog.page",
            json!({"contract":contract}),
        )
        .await
        .unwrap();
    assert_eq!(selected(&page), eligible.len());
    assert_eq!(http_support::post(port, &bearer, body.clone()).await.0, 200);

    // Turning all off clears them in one request.
    let changes: Vec<Value> = eligible.iter().map(|t| change(t, false)).collect();
    h.request("external-gateway.tools.set", json!({ "changes": changes }))
        .await
        .unwrap();
    assert_eq!(http_support::post(port, &bearer, body).await.0, 403);
    // The contract stays enabled with every tool off, so its tool list stays shown.
    let summary = h
        .request("external-gateway.catalog.page", json!({}))
        .await
        .unwrap();
    let row = summary["contracts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["contract"] == contract)
        .unwrap();
    assert_eq!(row["selected"], true, "{row}");
    assert_eq!(row["hostEnabled"], true, "{row}");
    let page = h
        .request(
            "external-gateway.catalog.page",
            json!({"contract":contract}),
        )
        .await
        .unwrap();
    assert_eq!(selected(&page), 0);
    assert!(page["tools"][0]["description"].is_string(), "{page}");
    h.shutdown().await.unwrap();
}
