# Older changes
## 1.2.0 (2023-12-06)
* (mcm1957) Adapter did not terminate in case of an exception. This has been fixed.
* (mcm1957) A response timeout has been added to network calls.
* (mcm1957) Adapter has been moved to iobroker-community-adapters organization
* (mcm1957) Dependencies have been updated

## 1.1.0 (2023-11-16)
* (bluefox) Added the current power flow data

## 1.0.1 (2023-08-18)
* (bluefox) Added JSON config and replaced `require` module with `axios`

## 0.3.0
* (Apollon77) Address review feedback from adapter review (see #19)

## 0.2.0
* (92lleo) Add default values for native config vars
* (92lleo) Set schedule to 15s to match api update rate
* (92lleo) Fix updating already created states (broken since new js-controller, see #9)
* (92lleo) Update dependencies
* (92lleo) Clear timer on unload
* (92lleo) Add a connection type and dataSource

## 0.1.1
* (92lleo) fix "object data is invalid" issue, now works with new js-controller
* (92lleo) update dependencies

## 0.1.0
* (92lleo) first beta release. overview data from inteverters are available

## 0.0.1
* (92lleo) initial release
